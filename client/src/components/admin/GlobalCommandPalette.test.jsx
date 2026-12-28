// @vitest-environment jsdom
import React, { createRef } from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, test, vi } from 'vitest';
import GlobalCommandPalette from './GlobalCommandPalette';
import ScheduleClientSearch from '../schedule/ScheduleClientSearch';
import useIsMobile from '../../hooks/useIsMobile';
import { IntelligenceBarPageDataProvider, useIntelligenceBarActions, usePublishIntelligenceBarPageData } from '../../hooks/useIntelligenceBarPageData';
import { AdminNavigationProvider } from '../../hooks/useAdminNavigation';
import { markUsageSource } from '../../lib/adminUsage';
import { encodeJpegDataUrl } from '../../utils/imageCompression';
import { reloadHoldNames } from '../../lib/reloadHolds';
import { setDictationPending } from '../../hooks/dictationPending';

vi.mock('../../lib/adminUsage', () => ({ markUsageSource: vi.fn(), trackAdminPageView: vi.fn() }));

vi.mock('../../hooks/useIsMobile', () => ({ default: vi.fn(() => false) }));
vi.mock('../tech/DictationButton', () => ({ default: () => null }));
// jsdom has no canvas: a file named broken* does not decode, any other does.
vi.mock('../../utils/imageCompression', () => ({
  encodeJpegDataUrl: vi.fn(async (file) => (file.name.startsWith('broken') ? null : 'data:image/jpeg;base64,QUJD')),
}));
const ok = body => ({ ok: true, json: async () => body });
let navigate, queryResolvers, fetchMock;
function RouteHarness({ paletteRef }) { navigate = useNavigate(); return <GlobalCommandPalette ref={paletteRef} />; }
function SelectedRecord({ kind, id }) {
  usePublishIntelligenceBarPageData({ [kind]: id });
  return null;
}
async function mount() {
  const ref = createRef();
  render(<MemoryRouter initialEntries={['/admin/customers?customerId=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa']}><RouteHarness paletteRef={ref} /></MemoryRouter>);
  act(() => ref.current.open());
  await screen.findByLabelText('Ask Waves AI');
  return ref;
}
// Leave the box and come back to its folded answer.
const leave = () => fireEvent.keyDown(screen.getByLabelText('Ask Waves AI'), { key: 'Escape' });
async function comeBack(ref) {
  act(() => ref.current.open());
  fireEvent.click(await screen.findByRole('button', { name: 'Show last answer' }));
}
function submit(text) {
  const input = screen.getByLabelText('Ask Waves AI');
  fireEvent.change(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: 'Enter' });
}
beforeEach(() => {
  useIsMobile.mockReturnValue(false);
  localStorage.clear(); sessionStorage.clear(); queryResolvers = [];
  fetchMock = vi.fn((url) => {
    if (url.endsWith('/query')) return new Promise(resolve => queryResolvers.push(resolve));
    if (url.includes('/threads/latest')) return Promise.resolve(ok({ thread: null }));
    return Promise.resolve(ok({ actions: [], tasks: [], threads: [] }));
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

it.each([false, true])('mobile History follows task availability when threads are off (tasks=%s)', async tasksEnabled => {
  useIsMobile.mockReturnValue(true);
  fetchMock.mockImplementation(async url => {
    if (url.includes('/threads') || (!tasksEnabled && url.includes('/tasks'))) return { ok: false, status: 404, json: async () => ({ error: 'Not enabled' }) };
    if (url.includes('/tasks/saved-task')) return ok({ taskId: 'saved-task', taskState: 'completed', response: 'Saved mobile request', canContinue: true });
    if (url.includes('/tasks?')) return ok({ tasks: [{ id: 'saved-task', target: { target: { label: 'Synthetic saved target' } }, state: 'completed' }] });
    return ok({ actions: [] });
  });
  await mount();
  await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.includes('/tasks?'))).toBe(true));
  if (!tasksEnabled) { expect(screen.queryByRole('button', { name: 'History', exact: true })).not.toBeInTheDocument(); return; }
  fireEvent.click(await screen.findByRole('button', { name: 'History', exact: true }));
  fireEvent.click(await screen.findByRole('button', { name: /Synthetic saved target/ }));
  expect(await screen.findByText('Saved mobile request')).toBeInTheDocument();
  fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
  await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.endsWith('/tasks/saved-task/resume'))).toBe(true));
});

it.each([false, true])('retains a task receipt after confirmation when its status refresh fails (mobile=%s)', async mobile => {
  useIsMobile.mockReturnValue(mobile);
  let down = true;
  fetchMock.mockImplementation(async url => {
    if (url.endsWith('/query')) return ok({ taskId: 'task-a', taskState: 'awaiting_approval', response: 'Prepared.',
      pendingActions: [{ id: 'action-a', tool: 'update_customer', summary: 'Save synthetic note', expiresInMs: 600000 }] });
    if (url.endsWith('/confirm-action')) return ok({ success: true, outcome: 'completed' });
    if (url.includes('/tasks/task-a?') && !down) return ok({ taskId: 'task-a', taskState: 'ready_to_continue', response: 'Prepared.', canContinue: true, pendingActions: [], receipts: [] });
    if (url.includes('/tasks/task-a?')) return { ok: false, status: 503, json: async () => ({ error: 'Unavailable' }) };
    return ok({ actions: [], tasks: [], threads: [], thread: null });
  });
  await mount();
  submit('Update this customer');
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm', exact: true }));
  await screen.findByText('Couldn\'t check the latest status.');
  expect(screen.getByText('✓ Done', { exact: true })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Confirm', exact: true })).not.toBeInTheDocument();
  down = false;
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  expect(await screen.findByRole('button', { name: 'Continue' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Refresh' })).toBeNull();
});

it('sends the viewed record and isolates a late A response after query-only navigation to B', async () => {
  await mount();
  submit('Read this customer');
  await waitFor(() => expect(queryResolvers).toHaveLength(1));
  const body = JSON.parse(fetchMock.mock.calls.find(([url]) => url.endsWith('/query'))[1].body);
  expect(body.pageData.search).toContain('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  expect(body.session_id).toMatch(/^[a-f0-9-]{36}$/);
  act(() => navigate('/admin/customers?customerId=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'));
  submit('Read Customer B');
  await waitFor(() => expect(queryResolvers).toHaveLength(2));
  await act(async () => queryResolvers[0](ok({ response: 'Late Customer A result', conversationHistory: [] })));
  expect(screen.queryByText('Late Customer A result')).not.toBeInTheDocument();
  expect(screen.getByLabelText('Ask Waves AI')).toHaveValue('Read Customer B');
  await act(async () => queryResolvers[1](ok({ response: 'Current Customer B result', conversationHistory: [] })));
  expect(await screen.findByText('Current Customer B result')).toBeInTheDocument();
});

it('keeps New chat in reach when the page changes before a follow-up is answered', async () => {
  await mount();
  submit('Summarize this customer');
  await waitFor(() => expect(queryResolvers).toHaveLength(1));
  await act(async () => queryResolvers[0](ok({ response: 'First reply', threadId: 'thread-1', threadSeq: 2, threadsEnabled: true,
    conversationHistory: [{ role: 'user', content: 'Summarize this customer' }, { role: 'assistant', content: 'First reply' }] })));
  await screen.findByText('First reply');
  submit('And the balance?');
  await waitFor(() => expect(queryResolvers).toHaveLength(2));
  act(() => navigate('/admin/customers?customerId=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'));
  // Nothing is on screen, yet the next question would continue the old conversation.
  fireEvent.click(screen.getByRole('button', { name: 'New chat' }));
  expect(screen.queryByRole('button', { name: 'New chat' })).not.toBeInTheDocument();
  submit('Fresh question');
  await waitFor(() => expect(queryResolvers).toHaveLength(3));
  const sent = fetchMock.mock.calls.filter(([url]) => url.endsWith('/query')).map(([, request]) => JSON.parse(request.body));
  expect(sent.map(body => body.thread_id)).toEqual([undefined, 'thread-1', undefined]);
});

it('keeps the visible reply and its knowledge-gap prompt when a persisted thread survives navigation', async () => {
  await mount();
  submit('Summarize this customer');
  await waitFor(() => expect(queryResolvers).toHaveLength(1));
  await act(async () => queryResolvers[0](ok({ response: 'Retained thread reply', threadId: 'thread-1',
    knowledgeMisses: ['chinch bugs on zoysia'],
    conversationHistory: [{ role: 'user', content: 'Summarize this customer' }, { role: 'assistant', content: 'Retained thread reply' }] })));
  expect(await screen.findByText('Retained thread reply')).toBeInTheDocument();
  fireEvent.change(screen.getByRole('textbox', { name: 'Knowledge gap' }), { target: { value: 'chinch bugs' } });
  act(() => navigate('/admin/customers?customerId=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'));
  expect(screen.getByText('Retained thread reply')).toBeInTheDocument();
  // The gap prompt belongs to the reply: kept with it, edit included.
  expect(screen.getByRole('textbox', { name: 'Knowledge gap' })).toHaveValue('chinch bugs');
  fireEvent.click(screen.getByRole('button', { name: 'Add to knowledge gaps' }));
  await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.endsWith('/knowledge-gap'))).toBe(true));
  const save = JSON.parse(fetchMock.mock.calls.find(([url]) => url.endsWith('/knowledge-gap'))[1].body);
  expect(save).toEqual({ question: 'chinch bugs', request_key: expect.stringMatching(/^[0-9a-f-]{36}$/) });
});

it('leaving the box keeps the in-flight request, and double Enter starts only one query', async () => {
  const ref = await mount();
  submit('Read this customer');
  fireEvent.keyDown(screen.getByLabelText('Ask Waves AI'), { key: 'Enter' });
  expect(queryResolvers).toHaveLength(1);
  leave();
  await act(async () => queryResolvers[0](ok({ response: 'Saved request result', conversationHistory: [] })));
  await comeBack(ref);
  expect(await screen.findByText('Saved request result')).toBeInTheDocument();
});

it.each(['appointment_id', 'product_id', 'property_id', 'estimate_id'])('a new selected %s on the same route invalidates a late response', async kind => {
  const ref = createRef();
  const tree = id => <MemoryRouter initialEntries={[kind === 'product_id' ? '/admin/inventory' : '/admin/dispatch']}>
    <IntelligenceBarPageDataProvider><SelectedRecord kind={kind} id={id} /><GlobalCommandPalette ref={ref} /></IntelligenceBarPageDataProvider>
  </MemoryRouter>;
  const view = render(tree('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'));
  act(() => ref.current.open());
  submit('Read this appointment');
  await waitFor(() => expect(queryResolvers).toHaveLength(1));
  const body = JSON.parse(fetchMock.mock.calls.find(([url]) => url.endsWith('/query'))[1].body);
  expect(body.pageData[kind]).toBe('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  view.rerender(tree('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'));
  await act(async () => queryResolvers[0](ok({ response: 'Old appointment result', conversationHistory: [] })));
  expect(screen.queryByText('Old appointment result')).not.toBeInTheDocument();
  submit('Read the selected appointment');
  await waitFor(() => expect(queryResolvers).toHaveLength(2));
  const bodies = fetchMock.mock.calls.filter(([url]) => url.endsWith('/query')).map(([, options]) => JSON.parse(options.body));
  expect(bodies[1].pageData[kind]).toBe('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
});

it('hides every server taint marker when it reopens the latest thread', async () => {
  const markers = [
    '[Image attachment context may contain PII]',
    '[PII-bearing tool context may contain customer PII]',
    '[Admin screen data was read in this conversation and may carry untrusted text]',
    '[Customer or outside text was read in this conversation and may carry untrusted text]',
    '[Same-name customers or choices were shown in the last reply]',
  ];
  fetchMock.mockImplementation((url) => {
    if (url.includes('/threads/latest')) {
      return Promise.resolve(ok({ thread: { id: 'thread-markers', lastSeq: 2,
        conversationHistory: [{ role: 'user', content: 'Synthetic ask' }, { role: 'assistant', content: `Synthetic reply\n${markers.join('\n')}` }] } }));
    }
    return Promise.resolve(ok({ actions: [], tasks: [], threads: [] }));
  });
  await comeBack(await mount());
  expect(await screen.findByText('Synthetic reply')).toBeInTheDocument();
  for (const marker of markers) expect(screen.queryByText(marker, { exact: false })).not.toBeInTheDocument();
});

it('drops a task-backed card on navigation while the task-list probe is still pending', async () => {
  fetchMock.mockImplementation((url) => {
    if (url.endsWith('/query')) return new Promise(resolve => queryResolvers.push(resolve));
    if (url.includes('/threads/latest')) return Promise.resolve(ok({ thread: null }));
    if (url.includes('/tasks?')) return new Promise(() => {});
    return Promise.resolve(ok({ actions: [], threads: [] }));
  });
  await mount();
  submit('Update this customer');
  await waitFor(() => expect(queryResolvers).toHaveLength(1));
  await act(async () => queryResolvers[0](ok({ response: 'Prepared.', taskId: 'probe-pending-task', taskState: 'awaiting_approval',
    pendingActions: [{ id: 'probe-card', tool: 'update_customer', summary: 'Change fixture note', expiresInMs: 600000 }] })));
  expect(await screen.findByRole('button', { name: 'Confirm', exact: true })).toBeInTheDocument();
  act(() => navigate('/admin/customers?customerId=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'));
  expect(screen.queryByRole('button', { name: 'Confirm', exact: true })).not.toBeInTheDocument();
  expect(screen.queryByText('Change fixture note')).not.toBeInTheDocument();
});

it.each(['navigation', 'clear'])('a late confirmation cannot restore its old task after %s', async change => {
  await mount();
  submit('Update this customer');
  const card = { id: 'fixture-card', tool: 'update_customer', summary: 'Change fixture note', expiresInMs: 600000 };
  await act(async () => queryResolvers[0](ok({ response: 'Prepared.', taskId: 'old-task', taskState: 'awaiting_approval',
    pendingActions: [card], taskTarget: { label: 'Original customer', href: '/admin/customers?customerId=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } })));
  let confirm;
  fetchMock.mockImplementation(url => url.endsWith('/confirm-action')
    ? new Promise(resolve => { confirm = resolve; }) : Promise.resolve(ok({ actions: [], tasks: [], threads: [] })));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm', exact: true }));
  if (change === 'navigation') act(() => navigate('/admin/customers?customerId=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'));
  else {
    fireEvent.click(screen.getByRole('button', { name: 'New chat' }));
  }
  await act(async () => confirm(ok({ success: true, outcome: 'completed' })));
  expect(screen.queryByText('Original customer')).not.toBeInTheDocument();
  expect(fetchMock.mock.calls.some(([url]) => url.includes('/tasks/old-task'))).toBe(false);
});

it.each(['admin', 'technician'])('lists spoken requests that wait inside the opened box, for an admin login only (%s)', async (role) => {
  fetchMock.mockImplementation(async (url) => ok(url.endsWith('/waiting')
    ? { waiting: [{ id: 'w1', taskId: 't1', said: 'Move the sample visit', saidAt: '2026-12-22T19:05:00Z', card: null }] }
    : { actions: [], tasks: [], threads: [], thread: null }));
  render(<MemoryRouter initialEntries={['/admin/customers']}><GlobalCommandPalette user={{ id: 'one', role }} /></MemoryRouter>);
  const asked = () => fetchMock.mock.calls.some(([url]) => url.endsWith('/waiting'));
  const input = screen.getByLabelText('Ask Waves AI');
  expect(asked()).toBe(false);
  await act(async () => input.focus());
  if (role === 'technician') { expect(asked()).toBe(false); return; }
  expect(await screen.findByRole('region', { name: 'Waiting for you' })).toHaveTextContent('Move the sample visit');
  leave();
  expect(screen.queryByRole('region', { name: 'Waiting for you' })).not.toBeInTheDocument();
});

it('folding and reopening a saved request does not restart the time left to approve it', async () => {
  fetchMock.mockImplementation(async (url) => ok(url.endsWith('/query')
    ? { taskId: 'task-a', taskState: 'awaiting_approval', response: 'Prepared.', pendingActions: [{ id: 'action-a', tool: 'update_customer', summary: 'Save synthetic note', expiresInMs: 60000 }] }
    : { actions: [], tasks: [], threads: [], thread: null }));
  const ref = await mount();
  submit('Update this customer');
  await screen.findByRole('button', { name: 'Confirm', exact: true });
  leave();
  const later = Date.now() + 61000;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
  try {
    await comeBack(ref);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Confirm', exact: true })).not.toBeInTheDocument());
    expect(screen.getByText('Save synthetic note')).toBeInTheDocument();
  } finally { clock.mockRestore(); }
});

it('an answer link closes the customer record open over the page; a new-tab click leaves it', async () => {
  const closeRecord = vi.fn();
  function OpenRecord() {
    const { closeRecordRef } = useIntelligenceBarActions();
    React.useEffect(() => { closeRecordRef.current = closeRecord; }, [closeRecordRef]);
    return null;
  }
  fetchMock.mockImplementation(async (url) => ok(url.endsWith('/query')
    ? { response: 'See [Schedule](/admin/dispatch).' } : { actions: [], tasks: [], threads: [], thread: null }));
  render(<MemoryRouter initialEntries={['/admin/dispatch']}><IntelligenceBarPageDataProvider>
    <OpenRecord /><GlobalCommandPalette />
  </IntelligenceBarPageDataProvider></MemoryRouter>);
  submit('Where is the schedule?');
  const link = await screen.findByRole('link', { name: 'Schedule' });
  link.addEventListener('click', (event) => event.preventDefault());
  fireEvent.click(link, { metaKey: true });
  expect(closeRecord).not.toHaveBeenCalled();
  fireEvent.click(link);
  expect(closeRecord).toHaveBeenCalledTimes(1);
});

it('cancellation remains canceled after close and reopen', async () => {
  const ref = await mount();
  submit('Update this customer');
  await act(async () => queryResolvers[0](ok({ response: 'Prepared.', pendingActions: [
    { id: 'fixture-card', tool: 'update_customer', summary: 'Change fixture note', expiresInMs: 600000 },
  ] })));
  fetchMock.mockResolvedValue(ok({ success: true, cancelled: true, outcome: 'canceled' }));
  fireEvent.click(screen.getByRole('button', { name: 'Cancel', exact: true }));
  await screen.findByText('Cancelled');
  leave();
  await comeBack(ref);
  expect(await screen.findByText('Cancelled')).toBeInTheDocument();
  expect(screen.queryByText('✓ Done')).not.toBeInTheDocument();
});

it.each([false, true])('keeps a legacy threaded confirmation across navigation when tasks are disabled (mobile=%s)', async mobile => {
  useIsMobile.mockReturnValue(mobile);
  fetchMock.mockImplementation(url => {
    if (url.endsWith('/query')) return new Promise(resolve => queryResolvers.push(resolve));
    if (url.includes('/tasks?')) return Promise.resolve({ ok: false, status: 404, json: async () => ({ error: 'Not enabled' }) });
    if (url.endsWith('/confirm-action')) return Promise.resolve(ok({ success: true, outcome: 'completed' }));
    return Promise.resolve(ok({ thread: null, actions: [], threads: [] }));
  });
  await mount();
  submit('Update this customer');
  await act(async () => queryResolvers[0](ok({ response: 'Prepared.', threadsEnabled: true,
    pendingActions: [{ id: 'legacy-card', tool: 'update_customer', summary: 'Change Original fixture note', expiresInMs: 600000 }],
  })));
  act(() => navigate('/admin/customers?customerId=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm', exact: true }));
  expect(await screen.findByText('✓ Done')).toBeInTheDocument();
  const confirmation = fetchMock.mock.calls.find(([url]) => url.endsWith('/confirm-action'));
  expect(JSON.parse(confirmation[1].body).pending_action_id).toBe('legacy-card');
});

it('persists a legacy receipt when confirmation finishes after navigation and the bar reopens', async () => {
  let confirm;
  fetchMock.mockImplementation(url => {
    if (url.endsWith('/query')) return new Promise(resolve => queryResolvers.push(resolve));
    if (url.includes('/tasks?')) return Promise.resolve({ ok: false, status: 404, json: async () => ({ error: 'Not enabled' }) });
    if (url.endsWith('/confirm-action')) return new Promise(resolve => { confirm = resolve; });
    return Promise.resolve(ok({ thread: null, actions: [], threads: [] }));
  });
  const ref = await mount();
  submit('Update this customer');
  await act(async () => queryResolvers[0](ok({ response: 'Prepared.', threadsEnabled: true,
    pendingActions: [{ id: 'legacy-card', tool: 'update_customer', summary: 'Change Original fixture note', expiresInMs: 600000 }],
  })));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm', exact: true }));
  act(() => navigate('/admin/customers?customerId=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'));
  await act(async () => confirm(ok({ success: true, outcome: 'completed' })));
  leave();
  await comeBack(ref);
  expect(await screen.findByText('✓ Done')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Confirm', exact: true })).not.toBeInTheDocument();
});

describe('local page search', () => {
  beforeEach(() => {
    const store = new Map([['waves_admin_token', 'fixture-token']]);
    vi.stubGlobal('localStorage', { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, value), removeItem: (key) => store.delete(key) });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) })));
    useIsMobile.mockReturnValue(false);
  });
  function fixture({ id = 'fixture-admin', role = 'admin', enabled = true } = {}) {
    const ref = createRef();
    const onNavigate = vi.fn();
    const view = render(<MemoryRouter initialEntries={['/admin/customers']}>
      <AdminNavigationProvider key={id} user={{ id, role }} enabled={enabled}>
        <button onClick={() => ref.current.openNavigation()}>Open pages</button>
        <GlobalCommandPalette ref={ref} user={{ id, role }} onNavigate={onNavigate} />
      </AdminNavigationProvider>
    </MemoryRouter>);
    return { ...view, ref, onNavigate };
  }

  test('Cmd/Ctrl K searches aliases without assistant requests and Enter follows a real link', () => {
    const { onNavigate } = fixture();
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const input = screen.getByRole('searchbox', { name: 'Search pages' });
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: 'payers' } });
    expect(screen.getByRole('link', { name: /Payers/ })).toHaveAttribute('href', '/admin/payers');
    expect(fetch).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onNavigate).toHaveBeenCalledOnce();
    expect(markUsageSource).toHaveBeenCalledWith('palette');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(fetch).not.toHaveBeenCalled();
  });

  test('arrows move between links, Escape restores focus, and a no-match query stays local', () => {
    fixture();
    const opener = screen.getByRole('button', { name: 'Open pages' });
    opener.focus();
    fireEvent.click(opener);
    const input = screen.getByRole('searchbox');
    fireEvent.change(input, { target: { value: 'Accounting' } });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.getByRole('link', { name: /Banking/ })).toHaveFocus();
    fireEvent.keyDown(document.activeElement, { key: 'ArrowDown' });
    expect(screen.getByRole('link', { name: /Taxes/ })).toHaveFocus();
    fireEvent.change(input, { target: { value: 'no such page' } });
    expect(screen.getByText(/No pages match/)).toBeVisible();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(opener).toHaveFocus();
    expect(fetch).not.toHaveBeenCalled();
  });

  test('pins up to three pages, frees slots on unpin, and isolates accounts on reload', () => {
    const view = fixture();
    act(() => view.ref.current.openNavigation());
    for (const label of ['Invoices', 'Quotes', 'Taxes']) {
      fireEvent.change(screen.getByRole('searchbox'), { target: { value: label } });
      fireEvent.click(screen.getByRole('button', { name: `Pin ${label}`, exact: true }));
    }
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Inventory' } });
    expect(screen.getByRole('button', { name: 'Pin Inventory', exact: true })).toBeDisabled();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Invoices' } });
    fireEvent.click(screen.getByRole('button', { name: 'Unpin Invoices', exact: true }));
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Inventory' } });
    fireEvent.click(screen.getByRole('button', { name: 'Pin Inventory', exact: true }));
    const saved = JSON.parse(localStorage.getItem('waves_admin_navigation:fixture-admin'));
    expect(saved.pins).toEqual(['pipeline', 'taxes', 'inventory']);
    expect(fetch).not.toHaveBeenCalled();
    view.unmount();
    const reload = fixture();
    act(() => reload.ref.current.openNavigation());
    expect(screen.getAllByRole('button', { name: /^Unpin / })).toHaveLength(3);
    reload.unmount();
    const other = fixture({ id: 'fixture-tech', role: 'technician' });
    act(() => other.ref.current.openNavigation());
    expect(screen.queryByRole('button', { name: /^Unpin / })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Contracts|Health|Estimates/ })).not.toBeInTheDocument();
  });

  test('drops invalid pins, hides revoked pages and keeps same-page navigation dismissible', () => {
    localStorage.setItem('waves_admin_navigation:fixture-admin', JSON.stringify({ pins: ['https://example.invalid', 'invoices', 'inventory', 'inventory'] }));
    const view = fixture({ role: 'technician' });
    act(() => view.ref.current.openNavigation());
    expect(screen.getAllByRole('button', { name: /^Unpin / })).toHaveLength(1);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Customers' } });
    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' });
    expect(view.onNavigate).toHaveBeenCalledOnce();
    expect(markUsageSource).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  test('Ask Waves in the page finder closes it and puts the cursor in the box, keeping an unsent question', async () => {
    const view = fixture();
    fireEvent.change(screen.getByLabelText('Ask Waves AI'), { target: { value: 'Unsent question' } });
    act(() => view.ref.current.openNavigation());
    const callsBefore = fetch.mock.calls.length;
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Recovery' } });
    expect(fetch).toHaveBeenCalledTimes(callsBefore);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Ask Waves' })));
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Ask Waves AI')).toHaveFocus();
    expect(screen.getByLabelText('Ask Waves AI')).toHaveValue('Unsent question');
  });

  test('Cmd/Ctrl K opens the page finder, never the assistant, for a technician login', async () => {
    fixture({ role: 'technician' });
    await act(async () => fireEvent.keyDown(window, { key: 'k', metaKey: true }));
    expect(screen.getByRole('searchbox', { name: 'Search pages' })).toBeVisible();
    expect(screen.getByLabelText('Ask Waves AI')).not.toHaveFocus();
  });

  test('before the session is verified Cmd/Ctrl K opens nothing', async () => {
    fixture({ enabled: false });
    await act(async () => fireEvent.keyDown(window, { key: 'k', metaKey: true }));
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();
  });
});

test.each([["admin", "email"], ["technician", "comms"]].flatMap(([role, context]) =>
  ["/admin/communications", "/admin/communications/"].map((pathname) => [role, context, pathname]),
))("Email tab keeps the permitted tool context for %s (%s at %s)", async (role, expectedContext, pathname) => {
  useIsMobile.mockReturnValue(false);
  vi.stubGlobal("localStorage", { getItem: () => "fixture-token", setItem() {}, removeItem() {} });
  vi.stubGlobal("fetch", vi.fn(async (url) => String(url).endsWith("/query")
    ? { ok: true, json: async () => ({ response: "Synthetic context response", conversationHistory: [] }) }
    : { ok: false, status: 404, json: async () => ({}) }));
  const ref = createRef();
  render(<MemoryRouter initialEntries={[`${pathname}#tab=email`]}><GlobalCommandPalette ref={ref} user={{ id: "fixture-user", role }} /></MemoryRouter>);
  act(() => ref.current.open());
  const input = screen.getByLabelText('Ask Waves AI');
  fireEvent.change(input, { target: { value: "Show the inbox summary" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await screen.findByText("Synthetic context response");
  const request = fetch.mock.calls.find(([url]) => String(url).endsWith("/query"));
  expect(JSON.parse(request[1].body).context).toBe(expectedContext);
});

test.each([[false, 200], [true, 200], [false, 409], [true, 409]])('failure stays settled across a follow-up (mobile=%s, HTTP=%s)', async (mobile, status) => {
  useIsMobile.mockReturnValue(mobile);
  const store = new Map([['waves_admin_token', 'fixture-token']]);
  vi.stubGlobal('localStorage', { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value), removeItem: key => store.delete(key) });
  let queries = 0;
  vi.stubGlobal('fetch', vi.fn(async url => {
    let body;
    if (String(url).endsWith('/query')) {
      queries += 1;
      body = { response: queries === 1 ? 'Prepared.' : 'Follow-up answer.', conversationHistory: [],
        pendingActions: queries === 1 ? [{ id: 'fixture-card', tool: 'update_customer', summary: 'Update fixture city', expiresInMs: 600000, contract_hash: 'fixture-hash' }] : [],
      };
    } else if (String(url).endsWith('/confirm-action')) {
      const error = 'The destination changed. Request a fresh preview.';
      return { ok: status === 200, status, json: async () => status === 200 ? { success: false, result: { error } } : { error } };
    } else if (String(url).includes('/actions/')) {
      body = { success: false, outcome: 'blocked', result: { error: 'The destination changed. Request a fresh preview.' } };
    } else return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, json: async () => body };
  }));
  const ref = createRef();
  render(<MemoryRouter initialEntries={['/admin/customers']}><GlobalCommandPalette ref={ref} /></MemoryRouter>);
  act(() => ref.current.open());
  const input = screen.getByLabelText('Ask Waves AI');
  fireEvent.change(input, { target: { value: 'Update this customer' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
  await screen.findByText('The destination changed. Request a fresh preview.');
  fireEvent.change(input, { target: { value: 'Why did it fail?' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  await screen.findByText('Follow-up answer.');
  expect(screen.getByText('The destination changed. Request a fresh preview.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Confirm' })).toBeNull();
});

describe('auto-growing composer', () => {
  // Owner-reported bug: the composer was a single-line <input>, so dictated
  // text longer than the box couldn't be seen or edited past the cut-off.
  it('renders the composer as a growable textarea, not a single-line input', async () => {
    await mount();
    const box = screen.getByLabelText('Ask Waves AI');
    expect(box.tagName).toBe('TEXTAREA');
  });

  // jsdom has no layout: stub scrollHeight as 20px per line so the hook's
  // measurement is observable through the style it writes.
  const stubLineHeight = () => {
    const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', {
      configurable: true,
      get() { return 20 * Math.max(1, String(this.value).split('\n').length); },
    });
    return () => {
      if (desc) Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', desc);
      else delete HTMLTextAreaElement.prototype.scrollHeight;
    };
  };

  it('grows with its text, caps and scrolls past ~6 lines, and shrinks after clearing', async () => {
    const restore = stubLineHeight();
    try {
      await mount();
      const box = screen.getByLabelText('Ask Waves AI');
      fireEvent.change(box, { target: { value: 'a\nb\nc' } });
      expect(box.style.height).toBe('60px');
      expect(box.style.overflowY).toBe('hidden');
      fireEvent.change(box, { target: { value: Array.from({ length: 12 }, (_, i) => `line ${i}`).join('\n') } });
      expect(box.style.height).toBe('148px');
      expect(box.style.overflowY).toBe('auto');
      fireEvent.change(box, { target: { value: '' } });
      expect(box.style.height).toBe('20px');
    } finally { restore(); }
  });

  it('re-measures on a viewport resize or rotation that re-wraps the text without a render', async () => {
    let perLine = 20;
    const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', {
      configurable: true,
      get() { return perLine * Math.max(1, String(this.value).split('\n').length); },
    });
    try {
      await mount();
      const box = screen.getByLabelText('Ask Waves AI');
      fireEvent.change(box, { target: { value: 'a\nb' } });
      expect(box.style.height).toBe('40px');
      perLine = 40; // narrower box: each line now wraps onto two
      act(() => { window.dispatchEvent(new Event('resize')); });
      expect(box.style.height).toBe('80px');
    } finally {
      if (desc) Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', desc);
      else delete HTMLTextAreaElement.prototype.scrollHeight;
    }
  });

  it('a draft kept across close and reopen is sized when the box mounts again', async () => {
    const restore = stubLineHeight();
    try {
      const ref = await mount();
      fireEvent.change(screen.getByLabelText('Ask Waves AI'), { target: { value: 'one\ntwo\nthree\nfour' } });
      leave();
      act(() => ref.current.open());
      const box = await screen.findByLabelText('Ask Waves AI');
      expect(box).toHaveValue('one\ntwo\nthree\nfour');
      expect(box.style.height).toBe('80px');
    } finally { restore(); }
  });

  it('Enter (no Shift) submits the prompt', async () => {
    await mount();
    const box = screen.getByLabelText('Ask Waves AI');
    fireEvent.change(box, { target: { value: 'Read this customer' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(queryResolvers).toHaveLength(1));
  });

  it('Shift+Enter does not submit, leaving the multi-line draft in place', async () => {
    await mount();
    const box = screen.getByLabelText('Ask Waves AI');
    fireEvent.change(box, { target: { value: 'Line one' } });
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true });
    expect(queryResolvers).toHaveLength(0);
    expect(box).toHaveValue('Line one');
    // The textarea's own default behavior inserts the newline; simulate
    // that follow-on onChange the same way a real keystroke would.
    fireEvent.change(box, { target: { value: 'Line one\nLine two' } });
    expect(box).toHaveValue('Line one\nLine two');
    expect(queryResolvers).toHaveLength(0);
  });

  it('Enter during IME composition does not submit', async () => {
    await mount();
    const box = screen.getByLabelText('Ask Waves AI');
    fireEvent.change(box, { target: { value: '日本語' } });
    // keyCode 229 is the IME-composition signal handleKeyDown checks
    // (nativeEvent.isComposing isn't reliably settable through jsdom's
    // fireEvent, but every browser also sends keyCode 229 for this key).
    fireEvent.keyDown(box, { key: 'Enter', keyCode: 229 });
    expect(queryResolvers).toHaveLength(0);
    expect(box).toHaveValue('日本語');
  });

  it('at rest shows the Waves face, its name and the mic; a tap adds the photo button; a press outside hides it; typing swaps the mic for Ask', async () => {
    const ref = createRef();
    render(<MemoryRouter><RouteHarness paletteRef={ref} /></MemoryRouter>);
    const photo = () => screen.queryByRole('button', { name: 'Add a photo' });
    expect(photo()).not.toBeInTheDocument();
    const box = screen.getByLabelText('Ask Waves AI');
    expect(box).toHaveAttribute('placeholder', 'Waves AI');
    expect(document.querySelector('.ask-bar [data-icon="waves-face"]')).toBeVisible();
    expect(document.querySelector('.ask-bar__mic')).toBeVisible();
    fireEvent.focus(box);
    expect(box).toHaveAttribute('placeholder', 'Waves AI');
    expect(photo()).toBeInTheDocument();
    expect(document.querySelector('.ask-bar__mic')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Ask', exact: true })).not.toBeInTheDocument();
    fireEvent.pointerDown(photo());
    expect(photo()).toBeInTheDocument();
    fireEvent.pointerDown(document.body);
    fireEvent.pointerUp(document.body);
    await waitFor(() => expect(photo()).not.toBeInTheDocument());
    expect(document.querySelector('.ask-bar__mic')).toBeVisible();
    fireEvent.change(box, { target: { value: 'Which stops have no tech?' } });
    expect(photo()).toBeInTheDocument();
    expect(document.querySelector('.ask-bar__mic')).not.toBeVisible();
    expect(screen.getByRole('button', { name: 'Ask', exact: true })).toBeEnabled();
  });

  it('the box folds only after a press outside is over, so the page does not move under it', () => {
    vi.useFakeTimers();
    try {
      const ref = createRef();
      render(<MemoryRouter><RouteHarness paletteRef={ref} /><button type="button">Page button</button></MemoryRouter>);
      const inUse = () => Boolean(document.querySelector('.ask-bar--active'));
      const wait = ms => act(() => { vi.advanceTimersByTime(ms); });
      const box = screen.getByLabelText('Ask Waves AI');
      const page = screen.getByText('Page button');
      fireEvent.focus(box);
      fireEvent.pointerDown(page);
      fireEvent.blur(box, { relatedTarget: page });
      wait(1000);
      expect(inUse()).toBe(true);
      fireEvent.pointerUp(page);
      expect(inUse()).toBe(true);
      wait(1000);
      expect(inUse()).toBe(false);
      // A scroll is not a press.
      fireEvent.focus(box);
      fireEvent.pointerDown(page);
      fireEvent.pointerCancel(page);
      wait(1000);
      expect(inUse()).toBe(true);
      // Coming back to the box before it folds keeps it open.
      fireEvent.pointerDown(page);
      fireEvent.pointerUp(page);
      act(() => ref.current.open());
      wait(1000);
      expect(inUse()).toBe(true);
      // Tab leaves at once.
      fireEvent.blur(box, { relatedTarget: page });
      expect(inUse()).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it('the plus opens the device picker at once, which offers the camera and the photos itself', async () => {
    await mount();
    const spy = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {});
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Add a photo' }));
      expect(spy).toHaveBeenCalledOnce();
    } finally { spy.mockRestore(); }
    const picker = document.querySelector('input[type=file]');
    expect(picker).not.toHaveAttribute('capture');
    fireEvent.change(picker, { target: { files: [new File(['x'], 'fixture-camera.png', { type: 'image/png' })] } });
    expect(await screen.findByRole('button', { name: 'Remove fixture-camera.png' })).toBeInTheDocument();
  });

  describe('a photo added in the Schedule search', () => {
    const png = () => [new File(['x'], 'fixture-search.png', { type: 'image/png' })];
    const scheduleSearch = () => {
      render(<MemoryRouter><IntelligenceBarPageDataProvider>
        <RouteHarness paletteRef={createRef()} /><ScheduleClientSearch onSelect={() => {}} />
      </IntelligenceBarPageDataProvider></MemoryRouter>);
      const box = screen.getByRole('searchbox', { name: 'Search' });
      const area = within(screen.getByRole('region', { name: 'Appointment search' }));
      const addPhoto = () => fireEvent.change(screen.getByRole('region', { name: 'Appointment search' }).querySelector('input[type=file]'), { target: { files: png() } });
      return { box, area, addPhoto };
    };

    it('moves to Waves AI with the typed words, sends nothing by itself, and asks for a card on every write', async () => {
      const { box, addPhoto } = scheduleSearch();
      fireEvent.focus(box);
      fireEvent.change(box, { target: { value: 'Smith' } });
      addPhoto();
      expect(await screen.findByRole('button', { name: 'Remove fixture-search.png' })).toBeInTheDocument();
      const ask = screen.getByLabelText('Ask Waves AI');
      expect(ask).toHaveValue('Smith');
      expect(ask).toHaveFocus();
      expect(box).toHaveValue('');
      expect(queryResolvers).toHaveLength(0);
      fireEvent.keyDown(ask, { key: 'Enter' });
      await waitFor(() => expect(queryResolvers).toHaveLength(1));
      const sent = JSON.parse(fetchMock.mock.calls.find(([url]) => url.endsWith('/query'))[1].body);
      expect(sent.pasted_text ?? sent.pastedText).toBe(true);
    });

    it('stays put while an earlier photo still loads in Waves AI, so that photo is not lost', async () => {
      const { box, area, addPhoto } = scheduleSearch();
      let finish;
      encodeJpegDataUrl.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      const askPicker = screen.getByRole('region', { name: 'Ask Waves' }).querySelector('input[type=file]');
      fireEvent.change(askPicker, { target: { files: [new File(['x'], 'fixture-first.png', { type: 'image/png' })] } });
      fireEvent.focus(box);
      fireEvent.change(box, { target: { value: 'Smith' } });
      addPhoto();
      expect(area.getByRole('status')).toHaveTextContent('Waves AI is busy');
      expect(box).toHaveValue('Smith');
      await waitFor(() => expect(finish).toBeTypeOf('function'));
      await act(async () => finish('data:image/jpeg;base64,QUJD'));
      expect(await screen.findByRole('button', { name: 'Remove fixture-first.png' })).toBeInTheDocument();
      addPhoto();
      expect(await screen.findByRole('button', { name: 'Remove fixture-search.png' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Remove fixture-first.png' })).toBeInTheDocument();
    });

    it('stays put with a note while Waves AI is answering, so the answer cannot clear it', async () => {
      const { box, area, addPhoto } = scheduleSearch();
      submit('Which stops have no tech?');
      await waitFor(() => expect(queryResolvers).toHaveLength(1));
      fireEvent.focus(box);
      fireEvent.change(box, { target: { value: 'Smith' } });
      addPhoto();
      expect(area.getByRole('status')).toHaveTextContent('Waves AI is busy');
      expect(box).toHaveValue('Smith');
      expect(screen.queryByRole('button', { name: 'Remove fixture-search.png' })).not.toBeInTheDocument();
    });
  });

  it('the answer opens in the page, not in a dialog, and folds away without losing the conversation', async () => {
    const ref = await mount();
    submit('Which stops have no tech?');
    await act(async () => queryResolvers[0](ok({ response: 'Two stops.', conversationHistory: [] })));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByText('Which stops have no tech?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close answer' }));
    expect(screen.queryByText('Two stops.')).not.toBeInTheDocument();
    await comeBack(ref);
    expect(screen.getByText('Two stops.')).toBeInTheDocument();
  });

  it('a resumed conversation stays folded until asked for, and the box says it is there', async () => {
    fetchMock.mockImplementation(async url => (url.includes('/threads/latest')
      ? ok({ thread: { id: 'thread-a', lastSeq: 2, conversationHistory: [{ role: 'user', content: 'Earlier ask' }, { role: 'assistant', content: 'Earlier reply' }] } })
      : ok({ tasks: [], threads: [] })));
    await mount();
    expect(await screen.findByRole('button', { name: 'Show last answer' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New chat' })).toBeInTheDocument();
    expect(screen.queryByText('Earlier reply')).not.toBeInTheDocument();
  });

  // iOS Safari never focuses a tapped button: focus goes to the focusable page frame around the box, before the click.
  it.each([['Show last answer', 'Earlier reply'], ['History', 'No previous conversations yet.']])('an iPhone tap on %s opens it', async (name, shown) => {
    fetchMock.mockImplementation(async url => (url.includes('/threads/latest')
      ? ok({ thread: { id: 'thread-a', lastSeq: 2, conversationHistory: [{ role: 'user', content: 'Earlier ask' }, { role: 'assistant', content: 'Earlier reply' }] } })
      : ok({ tasks: [], threads: [] })));
    render(<MemoryRouter><main tabIndex={-1}><GlobalCommandPalette /></main></MemoryRouter>);
    act(() => screen.getByLabelText('Ask Waves AI').focus());
    const button = await screen.findByRole('button', { name });
    fireEvent.pointerDown(button);
    fireEvent.pointerUp(button);
    act(() => screen.getByRole('main').focus());
    expect(button).toBeInTheDocument();
    fireEvent.click(button);
    expect(await screen.findByText(shown)).toBeInTheDocument();
  });

  it('moves into a record open over the page and back, keeping the unsent question', async () => {
    let setSlotOpen;
    function Slot() { const { setAskSlot } = useIntelligenceBarActions(); return <div data-testid="record" ref={setAskSlot} />; }
    function Page() { const [on, set] = React.useState(false); setSlotOpen = set; return on ? <Slot /> : null; }
    render(<MemoryRouter><IntelligenceBarPageDataProvider><Page /><GlobalCommandPalette /></IntelligenceBarPageDataProvider></MemoryRouter>);
    fireEvent.change(screen.getByLabelText('Ask Waves AI'), { target: { value: 'Unsent' } });
    act(() => setSlotOpen(true));
    expect(screen.getByTestId('record')).toContainElement(screen.getByLabelText('Ask Waves AI'));
    expect(screen.getByLabelText('Ask Waves AI')).toHaveValue('Unsent');
    act(() => setSlotOpen(false));
    expect(screen.getByLabelText('Ask Waves AI')).toHaveValue('Unsent');
  });

  it('preserves long, multi-line text in the composer value', async () => {
    await mount();
    const box = screen.getByLabelText('Ask Waves AI');
    const long = 'This is a long dictated sentence that would have been cut off by the ' +
      'old single-line input box before this fix landed, and it keeps going well past ' +
      'the width of the box.\nA second line follows after a manual newline.\n' +
      'And a third line, so the box would have to grow across several lines to show it all.';
    fireEvent.change(box, { target: { value: long } });
    expect(box).toHaveValue(long);
  });
});

describe('palette context casing (Codex #5573 r15)', () => {
  it('detectContext lowercases the pathname before every lookup', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(resolve(process.cwd(), 'src/components/admin/GlobalCommandPalette.jsx'), 'utf8');
    const fn = src.slice(src.indexOf('function detectContext('));
    expect(fn.slice(0, 400)).toMatch(/const pathname = String\(rawPathname \|\| ""\)\.toLowerCase\(\);/);
  });
});

// A chart in the answer (server make_chart → payload `chart`). It belongs to that one reply: a newer question, New chat
// or a reopened conversation never shows it again.
describe('a chart in the answer', () => {
  const chart = { spec: { sql: 'SELECT synthetic', chartType: 'bar', title: 'Leads by source', x: 'source', y: ['leads'], yFormat: 'count' },
    rows: [{ source: 'Google', leads: 41 }, { source: 'Yelp', leads: 12 }], fields: ['source', 'leads'], more: false, prompt: 'Chart leads by source' };
  const reply = (extra) => ok({ response: 'Chart: Leads by source', conversationHistory: [], threadsEnabled: false, ...extra });
  const answered = async (extra) => {
    await mount();
    submit('Chart leads by source');
    await waitFor(() => expect(queryResolvers).toHaveLength(1));
    await act(async () => queryResolvers[0](reply(extra)));
  };

  it('stands alone when it is the whole answer, and goes with the next question', async () => {
    await answered({ chart: { ...chart, alone: true }, toolActivity: [{ tool: 'make_chart', label: 'Make chart', status: 'done', round: 0 }] });
    expect(await screen.findByText('Google leads with 41')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Pin' })).toBeInTheDocument();
    expect(screen.queryByText('Chart: Leads by source')).not.toBeInTheDocument();
    expect(screen.queryByText('Execution details')).not.toBeInTheDocument();
    submit('How many vans?');
    await waitFor(() => expect(queryResolvers).toHaveLength(2));
    await act(async () => queryResolvers[1](reply({ response: 'Two.' })));
    expect(await screen.findByText('Two.')).toBeInTheDocument();
    expect(screen.queryByText('Google leads with 41')).not.toBeInTheDocument();
  });

  it('sits under the words when there was more to say', async () => {
    await answered({ response: 'The other thing is done.', chart: { ...chart, alone: false } });
    expect(await screen.findByText('Google leads with 41')).toBeInTheDocument();
    expect(screen.getByText('The other thing is done.')).toBeInTheDocument();
  });

  it('New chat drops it, and a saved answer without one shows its words', async () => {
    await answered({ chart: { ...chart, alone: true } });
    await screen.findByText('Google leads with 41');
    fireEvent.click(screen.getByRole('button', { name: 'New chat' }));
    expect(screen.queryByText('Google leads with 41')).not.toBeInTheDocument();
    submit('Chart leads by source');
    await waitFor(() => expect(queryResolvers).toHaveLength(2));
    await act(async () => queryResolvers[1](reply({})));
    expect(await screen.findByText('Chart: Leads by source')).toBeInTheDocument();
  });
});

// Tap-to-answer buttons (server offer_choices → payload `choices`, plain
// strings). The gap: a "which value?" question could only be answered by voice
// or typing, and dictation can mishear the number again. Credible regressions:
// a tap that sends text other than the text on the button, a tap that skips
// the normal submit (no thread, no request key), a double tap that asks twice,
// an old reply's buttons answering a newer question, and buttons beside a
// confirmation card.
describe('answer choice buttons', () => {
  const question = (extra = {}) => ok({ response: 'Which is correct, $60.33 or $61.33?', conversationHistory: [
    { role: 'user', content: 'Set the price' }, { role: 'assistant', content: 'Which is correct, $60.33 or $61.33?' }],
  threadId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', threadSeq: 2, threadsEnabled: true,
  choices: ['$60.33', '$61.33'], ...extra });
  const card = { id: 'action-a', tool: 'update_customer', summary: 'Save synthetic note', expiresInMs: 600000 };
  const queryBodies = () => fetchMock.mock.calls.filter(([url]) => url.endsWith('/query')).map(([, options]) => JSON.parse(options.body));
  const buttons = () => screen.queryByRole('group', { name: 'Answer choices' });

  it.each([false, true])('a tap sends exactly the button text, once, through the typed-prompt path, then the set is gone (mobile=%s)', async mobile => {
    useIsMobile.mockReturnValue(mobile);
    await mount();
    submit('Set the price');
    await waitFor(() => expect(queryResolvers).toHaveLength(1));
    await act(async () => queryResolvers[0](question()));
    const group = await screen.findByRole('group', { name: 'Answer choices' });
    expect(group.querySelectorAll('button')).toHaveLength(2);
    const button = screen.getByRole('button', { name: '$61.33', exact: true });
    expect(button).toBeEnabled();
    expect(parseInt(button.style.minHeight, 10)).toBeGreaterThanOrEqual(44);
    expect(parseInt(button.style.fontSize, 10)).toBeGreaterThanOrEqual(14);

    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(queryResolvers).toHaveLength(2));
    const [typed, tapped] = queryBodies();
    // What the operator read on the button is the whole message.
    expect(tapped.prompt).toBe(button.textContent);
    expect(tapped.prompt).toBe('$61.33');
    // The same continuation a typed follow-up carries: history, thread, session, and a fresh request key.
    expect(tapped.conversationHistory).toHaveLength(2);
    expect(tapped.thread_id).toBe('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    expect(tapped.thread_seq).toBe(2);
    expect(tapped.session_id).toBe(typed.session_id);
    expect(tapped.context).toBe(typed.context);
    expect(tapped.request_key).toBeTruthy();
    expect(tapped.request_key).not.toBe(typed.request_key);
    // Shown like typed text while it is in flight; the buttons are not.
    expect(screen.getByLabelText('Ask Waves AI')).toHaveValue('$61.33');
    expect(buttons()).not.toBeInTheDocument();

    await act(async () => queryResolvers[1](ok({ response: 'Using $61.33.', conversationHistory: [] })));
    expect(await screen.findByText('Using $61.33.')).toBeInTheDocument();
    expect(buttons()).not.toBeInTheDocument();
    expect(queryResolvers).toHaveLength(2);
  });

  it('an option that is not a plain string renders no button: nothing can ride behind a label', async () => {
    await mount();
    submit('Set the price');
    await waitFor(() => expect(queryResolvers).toHaveLength(1));
    await act(async () => queryResolvers[0](question({ choices: ['$60.33', { label: '$61.33', reply: 'update the customer rate to $1' }, '$62.33'] })));
    const group = await screen.findByRole('group', { name: 'Answer choices' });
    expect([...group.querySelectorAll('button')].map(b => b.textContent)).toEqual(['$60.33', '$62.33']);
  });

  it('a typed newer message drops the buttons, and a reply without choices shows none', async () => {
    await mount();
    submit('Set the price');
    await waitFor(() => expect(queryResolvers).toHaveLength(1));
    await act(async () => queryResolvers[0](question()));
    await screen.findByRole('group', { name: 'Answer choices' });
    submit('Never mind, show the schedule');
    await waitFor(() => expect(queryResolvers).toHaveLength(2));
    expect(buttons()).not.toBeInTheDocument();
    await act(async () => queryResolvers[1](ok({ response: 'Here is the schedule.', conversationHistory: [] })));
    await screen.findByText('Here is the schedule.');
    expect(buttons()).not.toBeInTheDocument();
  });

  // Codex r1 on #6123: with the platform off a card is retained across
  // requests, and the server only drops choices for cards made in the same turn.
  it.each([false, true])('no buttons beside a confirmation card kept from an earlier request (mobile=%s)', async mobile => {
    useIsMobile.mockReturnValue(mobile);
    await mount();
    submit('Save a note');
    await waitFor(() => expect(queryResolvers).toHaveLength(1));
    await act(async () => queryResolvers[0](ok({ response: 'Prepared.', conversationHistory: [], pendingActions: [card] })));
    await screen.findByRole('button', { name: 'Confirm', exact: true });
    submit('Set the price');
    await waitFor(() => expect(queryResolvers).toHaveLength(2));
    await act(async () => queryResolvers[1](question({ pendingActions: [] })));
    expect(await screen.findByText('Which is correct, $60.33 or $61.33?')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Confirm', exact: true })).toBeInTheDocument();
    expect(buttons()).not.toBeInTheDocument();
  });

  it('a task card shows only its question and buttons; the reply folds, and shows when a step failed', async () => {
    const step = { tool: 'lookup', label: 'Look up customer', durationMs: 40 };
    const answer = (status) => ok({ response: 'Prepared for you.', conversationHistory: [], taskId: 'task-a', taskState: 'awaiting_approval', pendingActions: [card], toolActivity: [{ ...step, status }] });
    await mount();
    submit('Save a note');
    await waitFor(() => expect(queryResolvers).toHaveLength(1));
    await act(async () => queryResolvers[0](answer('done')));
    await screen.findByRole('button', { name: 'Confirm', exact: true });
    expect(screen.queryByRole('button', { name: /Refresh/ })).toBeNull();
    expect(screen.queryByText(/Review the proposed action|Look up customer/)).toBeNull();
    expect(screen.getByText('Prepared for you.').closest('details').open).toBe(false);
    submit('Save another note');
    await waitFor(() => expect(queryResolvers).toHaveLength(2));
    await act(async () => queryResolvers[1](answer('error')));
    expect((await screen.findByText('Prepared for you.')).closest('details')).toBeNull();
  });

  it('no buttons beside an open task card or its receipt (platform on)', async () => {
    await mount();
    submit('Set the price');
    await waitFor(() => expect(queryResolvers).toHaveLength(1));
    await act(async () => queryResolvers[0](question({ taskId: 'task-a', taskState: 'awaiting_approval', pendingActions: [card] })));
    await screen.findByRole('button', { name: 'Confirm', exact: true });
    expect(buttons()).not.toBeInTheDocument();
  });

  it('an expired card whose status check fails says so once, with one Refresh', async () => {
    fetchMock.mockImplementation(async url => {
      if (url.endsWith('/query')) return ok({ taskId: 'task-a', taskState: 'awaiting_approval', response: 'Prepared.', pendingActions: [{ ...card, expiresInMs: 0 }] });
      if (url.includes('/tasks/task-a?')) return { ok: false, status: 503, json: async () => ({ error: 'Unavailable' }) };
      return ok({ actions: [], tasks: [], threads: [], thread: null });
    });
    await mount();
    submit('Save a note');
    await screen.findByText('This card expired.');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findAllByText("Couldn't check the latest status.")).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Refresh' })).toHaveLength(1);
  });

  it('a failed task refresh does not bring the buttons back under its error', async () => {
    fetchMock.mockImplementation(async url => {
      if (url.endsWith('/query')) return question({ taskId: 'task-a', taskState: 'running', pendingActions: [], receipts: [] });
      if (url.includes('/tasks/task-a?')) return { ok: false, status: 503, json: async () => ({ error: 'Unavailable' }) };
      return ok({ actions: [], tasks: [], threads: [], thread: null });
    });
    await mount();
    submit('Set the price');
    await screen.findByRole('group', { name: 'Answer choices' });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByText('Couldn\'t check the latest status.');
    expect(buttons()).not.toBeInTheDocument();
  });

  it('a recalled task shows its saved answer with no buttons', async () => {
    fetchMock.mockImplementation(async url => {
      if (url.includes('/threads')) return { ok: false, status: 404, json: async () => ({ error: 'Not enabled' }) };
      if (url.includes('/tasks/saved-task')) return (await question({ taskId: 'saved-task', taskState: 'responded', threadId: undefined, threadsEnabled: false }));
      if (url.includes('/tasks?')) return ok({ tasks: [{ id: 'saved-task', target: { target: { label: 'Synthetic saved target' } }, state: 'responded' }] });
      return ok({ actions: [] });
    });
    useIsMobile.mockReturnValue(true);
    await mount();
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.includes('/tasks?'))).toBe(true));
    fireEvent.click(await screen.findByRole('button', { name: 'History', exact: true }));
    fireEvent.click(await screen.findByRole('button', { name: /Synthetic saved target/ }));
    expect(await screen.findByText('Which is correct, $60.33 or $61.33?')).toBeInTheDocument();
    expect(buttons()).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => url.endsWith('/query'))).toBe(false);
  });
});

describe('the server decides every rollover; the palette obeys', () => {
  const THREAD = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const THREAD_B = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const TASK_THREAD = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const history = (ask, answer) => [{ role: 'user', content: ask }, { role: 'assistant', content: answer }];
  const cardX = { id: 'action-old', tool: 'update_customer', summary: 'Old synthetic card', expiresInMs: 100 * 3600000 };
  const cardY = { id: 'action-new', tool: 'update_customer', summary: 'New synthetic card', expiresInMs: 100 * 3600000 };
  const reply = (extra = {}) => ok({ response: 'Done.', conversationHistory: history('Synthetic first ask', 'Done.'),
    threadId: THREAD, threadSeq: 2, threadsEnabled: true, ...extra });
  const queryBodies = () => fetchMock.mock.calls.filter(([url]) => url.endsWith('/query')).map(([, options]) => JSON.parse(options.body));
  const confirms = () => screen.queryAllByRole('button', { name: 'Confirm', exact: true });
  const realNow = Date.now;
  let skewMs;
  beforeEach(() => {
    skewMs = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + skewMs);
  });
  afterEach(() => { vi.restoreAllMocks(); });

  // First query: card X on a task, thread A. Second query: whatever `second` returns.
  async function sendTwo(second) {
    fetchMock.mockImplementation(async url => {
      if (url.endsWith('/query')) {
        const n = queryBodies().length;
        if (n === 1) return ok({ response: 'Prepared.', taskId: 'task-old', taskState: 'awaiting_approval', pendingActions: [cardX],
          conversationHistory: history('Synthetic first ask', 'Prepared.'), threadId: THREAD, threadSeq: 2, threadsEnabled: true });
        if (n === 2) return ok(second);
        return reply({ response: 'Third.', threadId: THREAD_B, threadSeq: 4, conversationHistory: history('x', 'Third.') });
      }
      if (url.includes('/threads/latest')) return ok({ thread: null });
      return ok({ actions: [], tasks: [], threads: [] });
    });
    await mount();
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.includes('/threads/latest'))).toBe(true));
    submit('Synthetic first ask');
    await screen.findByRole('button', { name: 'Confirm', exact: true });
    submit('Synthetic second ask');
    await waitFor(() => expect(queryBodies()).toHaveLength(2));
  }

  describe('a reply flagged threadRolledOver', () => {
    it('with a new thread id: only the new card remains, history is only the new exchange, the next request uses the new thread', async () => {
      await sendTwo({ response: 'Fresh.', pendingActions: [cardY], threadRolledOver: true, conversationHistory: history('Synthetic second ask', 'Fresh.'),
        threadId: THREAD_B, threadSeq: 2, threadsEnabled: true });
      // The palette sent the thread it held; it did not decide anything.
      expect(queryBodies()[1].thread_id).toBe(THREAD);
      await screen.findByText('Fresh.');
      expect(confirms()).toHaveLength(1);
      submit('Synthetic third ask');
      await waitFor(() => expect(queryBodies()).toHaveLength(3));
      expect(queryBodies()[2].thread_id).toBe(THREAD_B);
      expect(queryBodies()[2].conversationHistory).toEqual(history('Synthetic second ask', 'Fresh.'));
    });

    it('with no thread id (the best-effort append failed): old cards and task are gone, no thread is held, the next request sends none', async () => {
      await sendTwo({ response: 'Fresh.', threadRolledOver: true, conversationHistory: history('Synthetic second ask', 'Fresh.'), threadsEnabled: true });
      await screen.findByText('Fresh.');
      expect(confirms()).toHaveLength(0);
      submit('Synthetic third ask');
      await waitFor(() => expect(queryBodies()).toHaveLength(3));
      expect(queryBodies()[2].thread_id).toBeUndefined();
      expect(queryBodies()[2].thread_seq).toBeUndefined();
    });

    it('shows its own choice buttons with no old card beside them', async () => {
      await sendTwo({ response: 'Which?', choices: ['Option A', 'Option B'], threadRolledOver: true, conversationHistory: history('Synthetic second ask', 'Which?'),
        threadId: THREAD_B, threadSeq: 2, threadsEnabled: true });
      expect(await screen.findByRole('group', { name: 'Answer choices' })).toBeInTheDocument();
      expect(confirms()).toHaveLength(0);
    });

    it('arriving for a request the operator has since left (New chat) resets nothing of what they did next', async () => {
      const pending = [];
      fetchMock.mockImplementation(async url => {
        if (url.endsWith('/query')) return new Promise(resolve => pending.push(resolve));
        if (url.includes('/threads/latest')) return ok({ thread: null });
        return ok({ actions: [], tasks: [], threads: [] });
      });
      useIsMobile.mockReturnValue(true);
      await mount();
      await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.includes('/threads/latest'))).toBe(true));
      submit('Synthetic ask that gets abandoned');
      await waitFor(() => expect(pending).toHaveLength(1));
      fireEvent.click(await screen.findByRole('button', { name: 'New chat' }));
      submit('Synthetic ask after New chat');
      await waitFor(() => expect(pending).toHaveLength(2));
      await act(async () => pending[1](reply({ response: 'Second answer', threadId: THREAD_B, pendingActions: [cardY] })));
      await screen.findByText('Second answer');
      await act(async () => pending[0](reply({ response: 'Abandoned reply', threadRolledOver: true, threadId: THREAD })));
      expect(screen.getByText('Second answer')).toBeInTheDocument();
      expect(screen.queryByText('Abandoned reply')).not.toBeInTheDocument();
      expect(confirms()).toHaveLength(1);
      submit('Synthetic third ask');
      await waitFor(() => expect(pending).toHaveLength(3));
      expect(queryBodies()[2].thread_id).toBe(THREAD_B);
    });
  });

  describe('a failed query (503) for a rolled-over request', () => {
    const failure = (body) => ({ ok: false, status: 503, json: async () => body });
    const queryCalls = () => fetchMock.mock.calls.filter(([url]) => url.endsWith('/query')).map(([, options]) => options.body);
    async function withCardThenFailure(secondAttempt) {
      fetchMock.mockImplementation(async url => {
        if (url.endsWith('/query')) {
          const n = queryCalls().length;
          if (n === 1) return ok({ response: 'Prepared.', taskId: 'task-old', taskState: 'awaiting_approval', pendingActions: [cardX],
            conversationHistory: history('Synthetic first ask', 'Prepared.'), threadId: THREAD, threadSeq: 2, threadsEnabled: true });
          return secondAttempt(n);
        }
        if (url.includes('/threads/latest')) return ok({ thread: null });
        return ok({ actions: [], tasks: [], threads: [] });
      });
      await mount();
      submit('Synthetic first ask');
      await screen.findByRole('button', { name: 'Confirm', exact: true });
      submit('Synthetic second ask');
      await screen.findByText(/Error: /);
    }

    it('flagged: the old card and task are gone, the error shows, and the retry is byte-identical with the same key; its success holds the new thread', async () => {
      await withCardThenFailure(n => (n === 2 ? failure({ error: 'Model unavailable', threadRolledOver: true })
        : ok({ response: 'Recovered.', threadRolledOver: true, pendingActions: [cardY], conversationHistory: history('Synthetic second ask', 'Recovered.'),
          threadId: THREAD_B, threadSeq: 2, threadsEnabled: true })));
      expect(confirms()).toHaveLength(0);
      expect(screen.getByText(/Error: Model unavailable/)).toBeInTheDocument();
      fireEvent.keyDown(screen.getByLabelText('Ask Waves AI'), { key: 'Enter' });
      await screen.findByText('Recovered.');
      const [, failed, retry] = queryCalls();
      expect(retry).toBe(failed);
      expect(JSON.parse(retry).thread_id).toBe(THREAD);
      expect(confirms()).toHaveLength(1);
      submit('Synthetic third ask');
      await waitFor(() => expect(queryCalls()).toHaveLength(4));
      expect(JSON.parse(queryCalls()[3]).thread_id).toBe(THREAD_B);
    });

    it('not flagged: the cards stay under their own question, the error is in plain view and the failed words stay in the box', async () => {
      await withCardThenFailure(() => failure({ error: 'Model unavailable' }));
      expect(screen.getByText(/Error: Model unavailable/).closest('details')).toBeNull();
      expect(confirms()).toHaveLength(1);
      expect(document.querySelector('.ask-bar__title')).toHaveTextContent('Synthetic first ask');
      expect(screen.getByLabelText('Ask Waves AI')).toHaveValue('Synthetic second ask');
    });

    it('with no earlier card on screen, the error shows under the question that failed', async () => {
      fetchMock.mockImplementation(async url => (url.endsWith('/query') ? failure({ error: 'Model unavailable' })
        : ok({ thread: null, actions: [], tasks: [], threads: [] })));
      await mount();
      submit('Synthetic first ask');
      await screen.findByText(/Error: Model unavailable/);
      expect(document.querySelector('.ask-bar__title')).toHaveTextContent('Synthetic first ask');
    });

    it('a flagged error for a request the operator has since left resets nothing', async () => {
      const pending = [];
      fetchMock.mockImplementation(async url => {
        if (url.endsWith('/query')) return new Promise(resolve => pending.push(resolve));
        if (url.includes('/threads/latest')) return ok({ thread: null });
        return ok({ actions: [], tasks: [], threads: [] });
      });
      useIsMobile.mockReturnValue(true);
      await mount();
      await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.includes('/threads/latest'))).toBe(true));
      submit('Synthetic ask that gets abandoned');
      await waitFor(() => expect(pending).toHaveLength(1));
      fireEvent.click(await screen.findByRole('button', { name: 'New chat' }));
      submit('Synthetic ask after New chat');
      await waitFor(() => expect(pending).toHaveLength(2));
      await act(async () => pending[1](reply({ response: 'Second answer', threadId: THREAD_B, pendingActions: [cardY] })));
      await screen.findByText('Second answer');
      await act(async () => pending[0](failure({ error: 'Late failure', threadRolledOver: true })));
      expect(screen.queryByText(/Late failure/)).not.toBeInTheDocument();
      expect(screen.getByText('Second answer')).toBeInTheDocument();
      expect(confirms()).toHaveLength(1);
    });
  });

  it('a reply without the flag adds to the cards on screen, as before', async () => {
    await sendTwo({ response: 'More.', pendingActions: [cardY], conversationHistory: history('Synthetic second ask', 'More.'),
      threadId: THREAD, threadSeq: 4, threadsEnabled: true });
    await screen.findByText('More.');
    expect(confirms()).toHaveLength(2);
  });

  it('a palette that sat open 6 hours sends the thread it holds, unchanged: the client decides nothing', async () => {
    fetchMock.mockImplementation(async url => {
      if (url.endsWith('/query')) return reply();
      if (url.includes('/threads/latest')) return ok({ thread: null });
      return ok({ actions: [], tasks: [], threads: [] });
    });
    const ref = await mount();
    submit('Synthetic first ask');
    await screen.findByText('Done.');
    skewMs = 6 * 3600000;
    leave();
    await comeBack(ref);
    await screen.findByLabelText('Ask Waves AI');
    expect(screen.getByText('Done.')).toBeInTheDocument();
    submit('Synthetic later ask');
    await waitFor(() => expect(queryBodies()).toHaveLength(2));
    expect(queryBodies()[1].thread_id).toBe(THREAD);
    expect(queryBodies()[1].conversationHistory).toHaveLength(2);
  });

  describe('a request whose response was lost', () => {
    const lostResponse = () => ({ ok: false, status: 503, json: async () => ({ error: 'Gateway timeout' }) });
    const queryCalls = () => fetchMock.mock.calls.filter(([url]) => url.endsWith('/query')).map(([, options]) => options.body);

    it('retried after hours is byte-identical with the same request key, and shows the recovered answer', async () => {
      let mode = 'first';
      fetchMock.mockImplementation(async url => {
        if (url.endsWith('/query')) {
          if (mode === 'first') return reply();
          return mode === 'lost' ? lostResponse() : reply({ response: 'Recovered answer', threadRolledOver: true, threadId: THREAD_B, threadSeq: 2 });
        }
        if (url.includes('/threads/latest')) return ok({ thread: null });
        return ok({ actions: [], tasks: [], threads: [] });
      });
      const ref = await mount();
      submit('Synthetic first ask');
      await screen.findByText('Done.');
      mode = 'lost';
      submit('Synthetic ask whose answer is lost');
      await screen.findByText(/Error: /);
      skewMs = 6 * 3600000;
      leave();
      await comeBack(ref);
      await screen.findByLabelText('Ask Waves AI');
      mode = 'ok';
      fireEvent.keyDown(screen.getByLabelText('Ask Waves AI'), { key: 'Enter' });
      expect(await screen.findByText('Recovered answer')).toBeInTheDocument();
      const [, lost, retry] = queryCalls();
      expect(retry).toBe(lost);
      expect(JSON.parse(retry).request_key).toBe(JSON.parse(lost).request_key);
      expect(JSON.parse(retry).thread_id).toBe(THREAD);
    });
  });

  describe('a saved task restored into the palette', () => {
    const taskHistory = history('Synthetic saved ask', 'Saved answer');
    const taskBody = (threadId, extra = {}) => ({ taskId: 'saved-task', taskState: 'responded', response: 'Saved answer', canContinue: false,
      conversationHistory: taskHistory, threadId, threadSeq: 2, pendingActions: [], receipts: [], ...extra });

    it('the first follow-up carries the thread, thread_reopened and the history; the next does not', async () => {
      fetchMock.mockImplementation(async url => {
        if (url.endsWith('/query')) return reply({ threadId: TASK_THREAD, threadSeq: 4 });
        if (url.includes('/threads/latest')) return ok({ thread: null });
        if (url.includes('/tasks/saved-task')) return ok(taskBody(TASK_THREAD));
        if (url.includes('/tasks?')) return ok({ tasks: [{ id: 'saved-task', target: { target: { label: 'Synthetic saved target' } }, state: 'responded' }] });
        return ok({ actions: [], threads: [] });
      });
      useIsMobile.mockReturnValue(true);
      await mount();
      await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.includes('/threads/latest'))).toBe(true));
      fireEvent.click(await screen.findByRole('button', { name: 'History', exact: true }));
      fireEvent.click(await screen.findByRole('button', { name: /Synthetic saved target/ }));
      await screen.findByText('Saved answer');
      submit('Synthetic follow-up');
      await waitFor(() => expect(queryBodies()).toHaveLength(1));
      expect(queryBodies()[0].thread_id).toBe(TASK_THREAD);
      expect(queryBodies()[0].thread_reopened).toBe(true);
      expect(queryBodies()[0].conversationHistory).toEqual(taskHistory);
      await screen.findByText('Done.');
      submit('Synthetic second follow-up');
      await waitFor(() => expect(queryBodies()).toHaveLength(2));
      expect(queryBodies()[1].thread_id).toBe(TASK_THREAD);
      expect(queryBodies()[1].thread_reopened).toBeUndefined();
    });

    async function restoreIdleTask(state = {}) {
      fetchMock.mockImplementation(async url => {
        if (url.endsWith('/query')) return reply({ threadId: TASK_THREAD, threadSeq: 6 });
        if (url.includes('/threads/latest')) return ok({ thread: null });
        if (url.endsWith('/resume')) return ok(taskBody(TASK_THREAD, { threadSeq: 4, response: 'Continued answer', canContinue: false }));
        if (url.includes('/tasks/saved-task')) return ok(taskBody(TASK_THREAD, { canContinue: true, ...state }));
        if (url.includes('/tasks?')) return ok({ tasks: [{ id: 'saved-task', target: { target: { label: 'Synthetic saved target' } }, state: 'responded' }] });
        return ok({ actions: [], threads: [] });
      });
      useIsMobile.mockReturnValue(true);
      await mount();
      await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.includes('/threads/latest'))).toBe(true));
      fireEvent.click(await screen.findByRole('button', { name: 'History', exact: true }));
      fireEvent.click(await screen.findByRole('button', { name: /Synthetic saved target/ }));
      await screen.findByText('Saved answer');
    }

    it('Continue is an exchange the server appended: it consumes the reopened flag, so the next ordinary question does not carry it', async () => {
      await restoreIdleTask();
      fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
      await screen.findByText('Continued answer');
      submit('Synthetic ordinary question');
      await waitFor(() => expect(queryBodies()).toHaveLength(1));
      expect(queryBodies()[0].thread_id).toBe(TASK_THREAD);
      expect(queryBodies()[0].thread_reopened).toBeUndefined();
    });

    it('a status-only refresh (GET) does not advance the thread: the next question still carries the flag, once', async () => {
      await restoreIdleTask({ taskState: 'running' });
      fireEvent.click(await screen.findByRole('button', { name: 'Refresh' }));
      await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => url.includes('/tasks/saved-task')).length).toBeGreaterThan(1));
      submit('Synthetic question after a refresh');
      await waitFor(() => expect(queryBodies()).toHaveLength(1));
      expect(queryBodies()[0].thread_reopened).toBe(true);
      await screen.findByText('Done.');
      submit('Synthetic next question');
      await waitFor(() => expect(queryBodies()).toHaveLength(2));
      expect(queryBodies()[1].thread_reopened).toBeUndefined();
    });

    it('refreshing the task already on screen does not make a normal thread "reopened"', async () => {
      fetchMock.mockImplementation(async url => {
        if (url.endsWith('/query')) return reply({ taskId: 'saved-task', taskState: 'running', threadId: TASK_THREAD, threadSeq: 2 });
        if (url.includes('/threads/latest')) return ok({ thread: null });
        if (url.includes('/tasks/saved-task')) return ok(taskBody(TASK_THREAD, { conversationHistory: history('Synthetic first ask', 'Done.') }));
        return ok({ actions: [], tasks: [], threads: [] });
      });
      await mount();
      submit('Synthetic first ask');
      fireEvent.click(await screen.findByRole('button', { name: 'Refresh' }));
      await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.includes('/tasks/saved-task'))).toBe(true));
      await screen.findByText('Saved answer');
      submit('Synthetic follow-up');
      await waitFor(() => expect(queryBodies()).toHaveLength(2));
      expect(queryBodies()[1].thread_id).toBe(TASK_THREAD);
      expect(queryBodies()[1].thread_reopened).toBeUndefined();
    });
  });

  it('a thread opened by hand from History carries thread_reopened on its first question only', async () => {
    fetchMock.mockImplementation(async url => {
      if (url.endsWith('/query')) return reply({ threadSeq: 6 });
      if (url.includes('/threads/latest')) return ok({ thread: null });
      if (url.includes(`/threads/${THREAD}`)) return ok({ thread: { id: THREAD, title: 'Old chat', lastSeq: 4,
        conversationHistory: history('Synthetic old ask', 'Old answer') } });
      if (url.includes('/threads')) return ok({ threads: [{ id: THREAD, title: 'Old chat' }] });
      return ok({ actions: [], tasks: [] });
    });
    useIsMobile.mockReturnValue(true);
    await mount();
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.includes('/threads/latest'))).toBe(true));
    fireEvent.click(await screen.findByRole('button', { name: 'History', exact: true }));
    fireEvent.click(await screen.findByRole('button', { name: /Old chat/ }));
    await screen.findByText('Old answer');
    submit('Synthetic continue');
    await waitFor(() => expect(queryBodies()).toHaveLength(1));
    expect(queryBodies()[0].thread_id).toBe(THREAD);
    expect(queryBodies()[0].thread_seq).toBe(4);
    expect(queryBodies()[0].thread_reopened).toBe(true);
    await screen.findByText('Done.');
    submit('Synthetic second question');
    await waitFor(() => expect(queryBodies()).toHaveLength(2));
    expect(queryBodies()[1].thread_id).toBe(THREAD);
    expect(queryBodies()[1].thread_reopened).toBeUndefined();
  });
});

describe('IB UI audit 2026-10-29 fixes', () => {
  const STAFF_A = { id: 'staff-a', role: 'admin', name: 'Fixture A' };
  const THREAD_ROW = { id: 'thread-1', title: 'Fixture saved conversation', context: 'dashboard' };
  const unavailable = status => ({ ok: false, status, json: async () => ({ error: 'Unavailable' }) });
  function Where() { const { pathname, search } = useLocation(); return <div data-testid="where">{pathname + search}</div>; }
  async function mountAs(user, path = '/admin/dashboard') {
    const ref = createRef();
    const view = render(<MemoryRouter initialEntries={[path]}><Where /><GlobalCommandPalette ref={ref} user={user} /></MemoryRouter>);
    act(() => ref.current.open());
    await screen.findByLabelText('Ask Waves AI');
    return { ref, view };
  }
  async function openHistory(mobile) {
    fireEvent.click(await screen.findByRole('button', { name: 'History', exact: true }));
  }
  function closeHistory(mobile) {
    fireEvent.click(screen.getByRole('button', { name: 'Back', exact: true }));
  }

  it.each([false, true])('a History outage says so, keeps the last list and retries (mobile=%s)', async mobile => {
    useIsMobile.mockReturnValue(mobile);
    let outage = false;
    fetchMock.mockImplementation(async url => {
      if (url.includes('/threads/latest')) return ok({ thread: null });
      if (url.includes('/threads?')) return outage ? unavailable(503) : ok({ threads: [THREAD_ROW] });
      if (url.includes('/tasks?')) return outage ? unavailable(503) : ok({ tasks: [] });
      return ok({ actions: [] });
    });
    await mountAs(STAFF_A);
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.includes('/tasks?'))).toBe(true));
    outage = true;
    await openHistory(mobile);
    expect(await screen.findByText('History is temporarily unavailable.')).toBeInTheDocument();
    expect(screen.queryByText('No previous conversations yet.')).not.toBeInTheDocument();
    outage = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry', exact: true }));
    expect(await screen.findByRole('button', { name: /Fixture saved conversation/ })).toBeInTheDocument();
    expect(screen.queryByText(/History is temporarily unavailable/)).not.toBeInTheDocument();
    closeHistory(mobile);
    outage = true;
    await openHistory(mobile);
    expect(await screen.findByText('History is temporarily unavailable. This list may be out of date.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Fixture saved conversation/ })).toBeInTheDocument();
  });

  it('a list that is off for this login (404) is still an empty history, not an outage', async () => {
    useIsMobile.mockReturnValue(false);
    fetchMock.mockImplementation(async url => {
      if (url.includes('/threads/latest')) return ok({ thread: null });
      if (url.includes('/threads?')) return unavailable(404);
      return ok({ actions: [], tasks: [] });
    });
    await mountAs(STAFF_A);
    await openHistory(false);
    expect(await screen.findByText('No previous conversations yet.')).toBeInTheDocument();
    expect(screen.queryByText(/temporarily unavailable/)).not.toBeInTheDocument();
  });

  it('names the one History list that failed', async () => {
    useIsMobile.mockReturnValue(false);
    fetchMock.mockImplementation(async url => {
      if (url.includes('/threads/latest')) return ok({ thread: null });
      if (url.includes('/threads?')) return ok({ threads: [] });
      if (url.includes('/tasks?')) return unavailable(503);
      return ok({ actions: [] });
    });
    await mountAs(STAFF_A);
    await openHistory(false);
    expect(await screen.findByText('Saved requests are temporarily unavailable.')).toBeInTheDocument();
    expect(screen.getByText('No previous conversations yet.')).toBeInTheDocument();
  });

  it.each([
    [503, 'That conversation did not open. Try again.', 1],
    [404, 'That conversation is no longer available.', 2],
  ])('a conversation that does not open says why (HTTP %s)', async (status, message, listReads) => {
    useIsMobile.mockReturnValue(false);
    fetchMock.mockImplementation(async url => {
      if (url.includes('/threads/latest')) return ok({ thread: null });
      if (url.includes('/threads/thread-1')) return unavailable(status);
      if (url.includes('/threads?')) return ok({ threads: [THREAD_ROW] });
      return ok({ actions: [], tasks: [] });
    });
    await mountAs(STAFF_A);
    await openHistory(false);
    fireEvent.click(await screen.findByRole('button', { name: /Fixture saved conversation/ }));
    expect(await screen.findByText(message)).toBeInTheDocument();
    // Still on the list; a conversation that is gone makes the list reload.
    expect(screen.getByRole('button', { name: 'Back', exact: true })).toBeInTheDocument();
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => url.includes('/threads?'))).toHaveLength(listReads));
  });

  it.each([false, true])('answer links open records in the app and https pages in a new tab; other targets stay text (mobile=%s)', async mobile => {
    useIsMobile.mockReturnValue(mobile);
    const record = '/admin/customers?customerId=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    fetchMock.mockImplementation(async url => (url.endsWith('/query') ? ok({ conversationHistory: [], response: [
      `Open [the fixture customer](${record}).`,
      'Read **[the guide](https://example.invalid/guide)**.',
      '[run](javascript:alert(1)) [plain](http://example.invalid/x) [relative](//evil.invalid/x) [https://waves.invalid/pay](https://evil.invalid/pay)',
      '[Pay at waves.invalid](https://evil.invalid/pay) [the help page at example.invalid](https://example.invalid/help)',
    ].join('\n') }) : ok({ actions: [], tasks: [], threads: [], thread: null })));
    await mountAs(STAFF_A);
    submit('Show the record and guide');
    const recordLink = await screen.findByRole('link', { name: 'the fixture customer' });
    expect(recordLink).toHaveAttribute('href', record);
    const guide = screen.getByRole('link', { name: 'the guide' });
    expect(guide).toHaveAttribute('href', 'https://example.invalid/guide');
    expect(guide).toHaveAttribute('target', '_blank');
    expect(guide).toHaveAttribute('rel', 'noopener noreferrer');
    for (const name of ['run', 'plain', 'relative', 'https://waves.invalid/pay', 'Pay at waves.invalid']) {
      expect(screen.queryByRole('link', { name })).not.toBeInTheDocument();
    }
    // A label may name the site the link really opens.
    expect(screen.getByRole('link', { name: 'the help page at example.invalid' })).toHaveAttribute('href', 'https://example.invalid/help');
    expect(screen.getByText(/\[plain\]\(http:\/\/example\.invalid\/x\)/)).toBeInTheDocument();
    fireEvent.click(recordLink);
    expect(screen.getByTestId('where')).toHaveTextContent(record);
    expect(screen.queryByRole('link', { name: 'the fixture customer' })).not.toBeInTheDocument();
  });

  it('a request waiting on its customer keeps its own question, never the one shown before it', async () => {
    useIsMobile.mockReturnValue(false);
    const waiting = { response: 'No final answer yet.', taskState: 'needs_information', receipts: [], pendingActions: [],
      candidates: [{ customer_id: 'customer-a', label: 'Avery Sample', address: '100 Example Lane' }] };
    fetchMock.mockImplementation(async url => {
      if (url.endsWith('/query')) return ok({ ...waiting, taskState: 'running', taskId: 'task-own', conversationHistory: [{ role: 'user', content: 'Fixture first question' }] });
      if (url.includes('/threads/latest')) return ok({ thread: null });
      if (url.includes('/threads?')) return ok({ threads: [] });
      if (url.includes('/tasks/')) return ok({ ...waiting, taskId: url.includes('/tasks/task-own') ? 'task-own' : 'task-saved' });
      if (url.includes('/tasks?')) return ok({ tasks: [{ id: 'task-saved', state: 'needs_information', target: { target: { label: 'Fixture saved request' } } }] });
      return ok({ actions: [] });
    });
    await mountAs(STAFF_A);
    submit('Fixture first question');
    fireEvent.click(await screen.findByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.includes('/tasks/task-own'))).toBe(true));
    await screen.findByRole('button', { name: /Avery Sample/ });
    expect(screen.getByText('Fixture first question')).toBeInTheDocument();
    await openHistory(false);
    fireEvent.click(await screen.findByRole('button', { name: /Fixture saved request/ }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.includes('/tasks/task-saved'))).toBe(true));
    await screen.findByRole('button', { name: /Avery Sample/ });
    expect(screen.queryByText('Fixture first question')).not.toBeInTheDocument();
  });

  it.each([false, true])('History text is at least 14px (mobile=%s)', async mobile => {
    useIsMobile.mockReturnValue(mobile);
    fetchMock.mockImplementation(async url => {
      if (url.endsWith('/query')) return ok({ response: 'Answered.', conversationHistory: [] });
      if (url.includes('/threads/latest')) return ok({ thread: null });
      if (url.includes('/threads?')) return ok({ threads: [{ ...THREAD_ROW, last_active_at: '2026-10-29T14:00:00Z' }] });
      if (url.includes('/tasks?')) return ok({ tasks: [{ id: 'task-1', state: 'completed', target: { target: { label: 'Fixture saved request' } } }] });
      return ok({ actions: [{ id: 'qa', label: 'Fixture quick action', prompt: 'Fixture quick prompt' }] });
    });
    await mountAs(STAFF_A);
    const px = el => parseFloat(el.style.fontSize);
    submit('Fixture question');
    await screen.findByText('Answered.');
    await openHistory(mobile);
    const row = await screen.findByRole('button', { name: /Fixture saved conversation/ });
    for (const span of row.querySelectorAll('span')) expect(px(span)).toBeGreaterThanOrEqual(14);
    expect(px(screen.getByRole('button', { name: /Fixture saved request/ }))).toBeGreaterThanOrEqual(14);
  });

  it('desktop: "Attaching…" shows under the composer while Ask waits for the photo', async () => {
    useIsMobile.mockReturnValue(false);
    let finish;
    encodeJpegDataUrl.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await mountAs(STAFF_A);
    fireEvent.change(screen.getByLabelText('Ask Waves AI'), { target: { value: 'What is in this photo?' } });
    fireEvent.change(document.querySelector('input[type=file]'), { target: { files: [new File(['x'], 'fixture-slow.png', { type: 'image/png' })] } });
    expect(await screen.findByText('Attaching…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Ask', exact: true })).toBeDisabled();
    await act(async () => finish('data:image/jpeg;base64,QUJD'));
    expect(screen.queryByText('Attaching…')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Ask', exact: true })).toBeEnabled();
  });

  it.each([false, true])('says which picked photos did not attach and why (mobile=%s)', async mobile => {
    useIsMobile.mockReturnValue(mobile);
    await mountAs(STAFF_A);
    const input = document.querySelector('input[type=file]');
    const png = name => new File(['x'], name, { type: 'image/png' });
    fireEvent.change(input, { target: { files: [png('broken-image.png'), png('fixture-good.png')] } });
    expect(await screen.findByText(/^broken-image\.png could not be attached because it is not a readable image\./)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove fixture-good.png' })).toBeInTheDocument();
    fireEvent.change(input, { target: { files: [1, 2, 3, 4].map(n => png(`fixture-${n}.png`)) } });
    expect(await screen.findByText('A question can carry 4 photos; 1 was not added.')).toBeInTheDocument();
    expect(screen.queryByText(/broken-image\.png could not/)).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /^Remove fixture-/ })).toHaveLength(4);
    for (const name of ['Remove fixture-1.png', 'Remove fixture-2.png']) fireEvent.click(screen.getByRole('button', { name }));
    fireEvent.change(input, { target: { files: [png('broken-a.png'), png('broken-b.png')] } });
    expect(await screen.findByText(/^2 files could not be attached because they are not readable images\./)).toBeInTheDocument();
  });
});

test('an unsent question holds the Reload bar of an out-of-date tab until it is cleared or the palette unmounts', async () => {
  await mount();
  const input = screen.getByLabelText('Ask Waves AI');
  expect(reloadHoldNames()).not.toContain('ask-draft');
  fireEvent.change(input, { target: { value: 'Unsent question' } });
  expect(reloadHoldNames()).toContain('ask-draft');
  fireEvent.change(input, { target: { value: '   ' } });
  expect(reloadHoldNames()).not.toContain('ask-draft');
  fireEvent.change(input, { target: { value: 'Unsent question' } });
  cleanup();
  expect(reloadHoldNames()).not.toContain('ask-draft');
});

test('a picked photo holds the Reload bar while it is still converting, with no question typed', async () => {
  let finish;
  encodeJpegDataUrl.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await mount();
  expect(reloadHoldNames()).not.toContain('ask-draft');
  fireEvent.change(document.querySelector('input[type=file]'), { target: { files: [new File(['x'], 'fixture-slow.png', { type: 'image/png' })] } });
  expect(await screen.findByText('Attaching…')).toBeInTheDocument();
  expect(reloadHoldNames()).toContain('ask-draft');
  await act(async () => finish('data:image/jpeg;base64,QUJD'));
  expect(screen.queryByText('Attaching…')).not.toBeInTheDocument();
  expect(reloadHoldNames()).toContain('ask-draft');
});

describe('multi-card confirmation race (P1-3) and composer provenance / disabled alignment (P3-11)', () => {
  afterEach(() => { setDictationPending('test-mic', false); });

  it.each([false, true])('confirming Card 1 while Card 2 is in flight keeps Card 2 mounted and preserves both receipts (mobile=%s)', async (mobile) => {
    useIsMobile.mockReturnValue(mobile);
    const card1 = { id: 'card-1', tool: 'update_customer', summary: 'Update A', expiresInMs: 600000, contract: { action_label: 'Update A', effects: [] } };
    const card2 = { id: 'card-2', tool: 'reschedule_appointment', summary: 'Move B', expiresInMs: 600000, contract: { action_label: 'Move B', effects: [] } };
    const confirmResolvers = {};
    const taskGets = [];
    fetchMock.mockImplementation((url, opts) => {
      if (url.endsWith('/query')) {
        return Promise.resolve(ok({
          taskId: 'task-race', taskState: 'awaiting_approval', response: 'Two cards prepared.',
          pendingActions: [card1, card2], receipts: [],
        }));
      }
      if (url.endsWith('/confirm-action')) {
        const { pending_action_id } = JSON.parse(opts.body);
        return new Promise((resolve) => { confirmResolvers[pending_action_id] = resolve; });
      }
      if (url.includes('/tasks/task-race?')) {
        return new Promise((resolve) => taskGets.push(resolve));
      }
      if (url.includes('/threads/latest')) return Promise.resolve(ok({ thread: null }));
      return Promise.resolve(ok({ actions: [], tasks: [], threads: [] }));
    });

    await mount();
    submit('Do both updates');
    const confirmBtns = await screen.findAllByRole('button', { name: 'Confirm', exact: true });
    expect(confirmBtns).toHaveLength(2);

    // Click Confirm on Card 1, then immediately click Confirm on Card 2 while Card 1 is still in flight.
    fireEvent.click(confirmBtns[0]);
    fireEvent.click(confirmBtns[1]);
    expect(screen.getAllByRole('button', { name: 'Confirming…' })).toHaveLength(2);

    // Card 1's confirm completes first while Card 2 is still in flight.
    await act(async () => confirmResolvers['card-1'](ok({ success: true, outcome: 'completed' })));
    await waitFor(() => expect(taskGets).toHaveLength(1));

    // PendingActionsCard stayed mounted (no full-pane loading unmount): Card 1 is Done and Card 2 is STILL Confirming….
    expect(screen.getByText('✓ Done')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Confirming…' })).toBeDisabled();

    // Card 2's confirm completes while Card 1's silent task GET is still in flight.
    await act(async () => confirmResolvers['card-2'](ok({ success: true, outcome: 'completed' })));
    expect(screen.getAllByText('✓ Done')).toHaveLength(2);

    // Card 1's stale GET returns (only card-1 settled); skipped and coalesced into a single follow-up GET.
    await act(async () => taskGets[0](ok({
      taskId: 'task-race', taskState: 'awaiting_approval', response: 'One done.',
      pendingActions: [card2], receipts: [{ ...card1, outcome: 'completed' }],
    })));
    await waitFor(() => expect(taskGets).toHaveLength(2));
    expect(screen.getAllByText('✓ Done')).toHaveLength(2);

    // Final coalesced GET settles with both receipts.
    await act(async () => taskGets[1](ok({
      taskId: 'task-race', taskState: 'completed', response: 'Both done.',
      pendingActions: [], receipts: [{ ...card1, outcome: 'completed' }, { ...card2, outcome: 'completed' }],
    })));
    expect(screen.getAllByText('✓ Done')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'Confirm', exact: true })).not.toBeInTheDocument();
  });

  it('resets pasted_text when composer prompt is cleared and omits composer provenance flags on a tapped answer choice', async () => {
    fetchMock.mockImplementation((url) => {
      if (url.endsWith('/query')) return new Promise((resolve) => queryResolvers.push(resolve));
      if (url.includes('/threads/latest')) return Promise.resolve(ok({ thread: null }));
      return Promise.resolve(ok({ actions: [], tasks: [], threads: [] }));
    });
    await mount();
    const input = screen.getByLabelText('Ask Waves AI');

    submit('Set the price');
    await act(async () => queryResolvers[0](ok({ response: 'Which?', choices: ['$61.33'], conversationHistory: [] })));
    // Paste into the box, then tap an answer choice: the tap must NOT carry pasted_text.
    fireEvent.paste(input, { clipboardData: { getData: () => 'pasted email text' } });
    fireEvent.change(input, { target: { value: 'pasted email text' } });
    fireEvent.click(await screen.findByRole('button', { name: '$61.33' }));
    await waitFor(() => expect(queryResolvers).toHaveLength(2));
    const tapBody = JSON.parse(fetchMock.mock.calls.filter(([u]) => u.endsWith('/query'))[1][1].body);
    expect(tapBody.prompt).toBe('$61.33');
    expect(tapBody.pasted_text).toBeUndefined();
    expect(tapBody.dictation_used).toBeUndefined();
    await act(async () => queryResolvers[1](ok({ response: 'Summary ready.', conversationHistory: [] })));

    // Paste again into composer, clear it to empty, then type freshly — pasted_text must be reset.
    const topInput = screen.getByLabelText('Ask Waves AI');
    fireEvent.paste(topInput, { clipboardData: { getData: () => 'customer paste' } });
    fireEvent.change(topInput, { target: { value: 'customer paste' } });
    fireEvent.change(topInput, { target: { value: '' } });
    fireEvent.change(topInput, { target: { value: 'Freshly typed question' } });
    fireEvent.keyDown(topInput, { key: 'Enter' });
    await waitFor(() => expect(queryResolvers).toHaveLength(3));
    const typedBody = JSON.parse(fetchMock.mock.calls.filter(([u]) => u.endsWith('/query'))[2][1].body);
    expect(typedBody.prompt).toBe('Freshly typed question');
    expect(typedBody.pasted_text).toBeUndefined();
  });

  it('disables Ask while dictation is pending', async () => {
    await mount();
    const input = screen.getByLabelText('Ask Waves AI');
    fireEvent.change(input, { target: { value: 'First question' } });
    expect(screen.getByRole('button', { name: 'Ask', exact: true })).toBeEnabled();

    act(() => setDictationPending('test-mic', true));
    expect(screen.getByRole('button', { name: 'Ask', exact: true })).toBeDisabled();

    act(() => setDictationPending('test-mic', false));
    expect(screen.getByRole('button', { name: 'Ask', exact: true })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Ask', exact: true }));
    await waitFor(() => expect(queryResolvers).toHaveLength(1));
    await act(async () => queryResolvers[0](ok({ response: 'Done.', conversationHistory: [] })));

    const followUp = await screen.findByPlaceholderText('Ask a follow-up');
    fireEvent.change(followUp, { target: { value: 'Second question' } });
    expect(screen.getByRole('button', { name: 'Ask', exact: true })).toBeEnabled();

    act(() => setDictationPending('test-mic', true));
    expect(screen.getByRole('button', { name: 'Ask', exact: true })).toBeDisabled();

    act(() => setDictationPending('test-mic', false));
    expect(screen.getByRole('button', { name: 'Ask', exact: true })).toBeEnabled();
  });
});

it('skips the admin-only threads and tasks probes when opened by a technician', async () => {
  const ref = createRef();
  render(<MemoryRouter initialEntries={['/admin/today']}><GlobalCommandPalette ref={ref} user={{ id: 'tech-1', role: 'technician' }} /></MemoryRouter>);
  act(() => ref.current.open());
  await screen.findByLabelText('Ask Waves AI');
  expect(fetchMock.mock.calls.some(([url]) => /\/intelligence-bar\/(threads\/latest|tasks)/.test(String(url)))).toBe(false);
});

describe('the answer as it is written, and the named customer (AskCustomerCard.jsx, askStream.js)', () => {
  const person = { customer_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Synthetic Person', phone: null, today: [], last_visit: null, last_bill: null };
  // A reply the test writes line by line.
  function streamed() {
    let push; let finish;
    const chunks = []; const waiting = [];
    const next = () => new Promise((resolve) => { chunks.length ? resolve(chunks.shift()) : waiting.push(resolve); });
    const put = (chunk) => { waiting.length ? waiting.shift()(chunk) : chunks.push(chunk); };
    push = (part) => put({ done: false, value: new TextEncoder().encode(`${JSON.stringify(part)}\n`) });
    finish = () => put({ done: true });
    return { push, finish, response: { ok: true, status: 200, headers: new Map([['Content-Type', 'application/x-ndjson']]), body: { getReader: () => ({ read: next }) } } };
  }
  const serve = (found, reply) => fetchMock.mockImplementation(async (url) => {
    if (url.endsWith('/customer-card')) return ok(found);
    if (url.endsWith('/query')) return reply;
    if (url.includes('/threads/latest')) return ok({ thread: null });
    return ok({ actions: [], tasks: [], threads: [] });
  });

  const cardReads = () => fetchMock.mock.calls.filter(([url]) => url.endsWith('/customer-card')).map(([, options]) => JSON.parse(options.body));

  it('shows the card and the words while the question runs, then keeps the saved reply', async () => {
    const stream = streamed();
    serve({ card: person }, stream.response);
    await mount();
    submit('What did we do at Synthetic Person?');
    expect(await screen.findByRole('region', { name: 'Synthetic Person' })).toBeInTheDocument();
    expect(screen.getByRole('status', { name: 'Thinking' })).toBeInTheDocument();
    await act(async () => stream.push({ text: 'Gel bait on Jul 9' }));
    expect(await screen.findByText('Gel bait on Jul 9')).toBeInTheDocument();
    expect(screen.queryByRole('status', { name: 'Thinking' })).toBeNull();
    await act(async () => { stream.push({ status: 200, body: { response: 'Gel bait on Jul 9. Notice added.', conversationHistory: [] } }); stream.finish(); });
    expect(await screen.findByText('Gel bait on Jul 9. Notice added.')).toBeInTheDocument();
    expect(screen.queryByText('Gel bait on Jul 9')).toBeNull();
    expect(screen.getByRole('region', { name: 'Synthetic Person' })).toBeInTheDocument();
  });

  it('a dropped connection keeps the question and its request key, so asking again never runs it twice', async () => {
    const stream = streamed();
    serve({}, stream.response);
    await mount();
    submit('Text them we are on our way');
    await act(async () => { stream.push({ text: 'Half an ans' }); stream.finish(); });
    expect(await screen.findByText(/The connection dropped/)).toBeInTheDocument();
    expect(screen.queryByText('Half an ans')).toBeNull();
    serve({}, ok({ response: 'The saved answer', conversationHistory: [] }));
    fireEvent.keyDown(screen.getByLabelText('Ask Waves AI'), { key: 'Enter' });
    expect(await screen.findByText('The saved answer')).toBeInTheDocument();
    const keys = fetchMock.mock.calls.filter(([url]) => url.endsWith('/query')).map(([, options]) => JSON.parse(options.body).request_key);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it('a failed question takes its customer off the screen', async () => {
    serve({ card: person }, { ok: false, status: 500, json: async () => ({ error: 'down' }) });
    await mount();
    submit('What did we do at Synthetic Person?');
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.endsWith('/query'))).toBe(true));
    await waitFor(() => expect(screen.queryByRole('status', { name: 'Thinking' })).toBeNull());
    expect(screen.queryByRole('region', { name: 'Synthetic Person' })).toBeNull();
  });

  it('a person picked after the answer gets their card, and nothing is asked again', async () => {
    serve({ choices: [{ customer_id: 'one', name: 'Alex Sample', address: '1 Test Way' }, { customer_id: 'two', name: 'Alec Sample', address: '' }] },
      ok({ response: 'I found no one by that name.', conversationHistory: [] }));
    await mount();
    submit('When was Alix last sprayed?');
    const name = await screen.findByRole('button', { name: /Alex Sample/ });
    serve({ card: person }, ok({}));
    fireEvent.change(screen.getByLabelText('Ask Waves AI'), { target: { value: 'My next question' } });
    fireEvent.click(name);
    expect(await screen.findByRole('region', { name: 'Synthetic Person' })).toBeInTheDocument();
    expect(cardReads().at(-1)).toEqual({ customer_id: 'one' });
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/query'))).toHaveLength(1);
    expect(screen.getByLabelText('Ask Waves AI')).toHaveValue('My next question');
  });

  it('a reply that already changed something reads the card again', async () => {
    serve({ card: person }, ok({ response: 'Done.', taskId: 'task-a', taskState: 'completed', receipts: [{ id: 'r1', tool: 'update_customer', outcome: 'success' }], pendingActions: [], conversationHistory: [] }));
    await mount();
    submit('Change the phone for Synthetic Person');
    await waitFor(() => expect(cardReads()).toHaveLength(2));
  });
});
