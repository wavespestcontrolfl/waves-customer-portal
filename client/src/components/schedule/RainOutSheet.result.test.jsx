// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../hooks/useIsMobile', () => ({ default: () => false }));
vi.mock('./useBestTimes', () => ({
  useBestTimes: () => ({ pickedByTech: [], availability: null, checking: false }),
}));

vi.mock('./AvailabilityStrip', () => ({ default: () => <div data-testid="open-times-box" /> }));
vi.mock('./ScheduleSaveNotice', () => ({ showScheduleSaveNotice: vi.fn() }));

import RainOutSheet from './RainOutSheet';
import { showScheduleSaveNotice } from './ScheduleSaveNotice';

// The dispatch sheet reads its commit result through the shared helper; these
// pin the visible behavior: attention results keep the sheet open and lock Move.
const json = (body) => ({ ok: true, json: async () => body });
let commitBody;
let optionsExtra;
let pickBody;
let fetchMock;
let optionsRefusal;

beforeEach(() => {
  optionsExtra = {};
  optionsRefusal = null;
  pickBody = null;
  localStorage.setItem('waves_admin_token', 'fixture-only');
  fetchMock = vi.fn(async (url, init) => {
    const path = String(url);
    if (path.split('?')[0].endsWith('/rain-out-options')) {
      if (optionsRefusal) return { ok: false, status: 403, json: async () => optionsRefusal };
      return json({
        sameDay: [], days: [{ kind: 'day', date: '2099-01-02', window: { start: '09:00', end: '10:00' }, display: 'Fri, Jan 2, 9:00 AM-10:00 AM' }],
        service: { window: { start: '10:00', end: '11:00' } }, remainingRouteCount: 0,
        ...optionsExtra,
      });
    }
    if (path.endsWith('/customer-pick') && init?.method === 'POST') {
      return { ok: pickBody.status === 200, status: pickBody.status, json: async () => pickBody.body };
    }
    if (path.endsWith('/rain-out') && init?.method === 'POST') return json(commitBody);
    return json({});
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

async function move(onDone, onClose = vi.fn()) {
  render(<RainOutSheet service={{ id: 'visit-1', customerName: 'Fixture Customer' }} onClose={onClose} onDone={onDone} />);
  const button = await screen.findByRole('button', { name: 'Move appointment' });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
}

describe('RainOutSheet commit result', () => {
  it('closes with the X before anything is moved', async () => {
    const onClose = vi.fn();
    render(<RainOutSheet service={{ id: 'visit-1', customerName: 'Fixture Customer' }} onClose={onClose} onDone={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('keeps a not-texted result on screen and locks a second Move', async () => {
    commitBody = { movedCount: 1, failedCount: 0, results: [{ id: 'visit-1', ok: true, smsSent: false }] };
    const onDone = vi.fn();
    const onClose = vi.fn();
    await move(onDone, onClose);
    expect(await screen.findByText(/customer NOT texted\.\s+Some customers were NOT texted/)).toBeInTheDocument();
    expect(onDone).toHaveBeenCalledWith(expect.objectContaining({ movedCount: 1, notTexted: true, failedCount: 0, overlapCount: 0 }));
    expect(screen.getByRole('button', { name: 'Moved' })).toBeDisabled();
    // What is left is the X (owner 2026-12-26), not a Cancel that can no longer cancel.
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
    expect(screen.queryByText('Close')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('hands a clean move to the parent with no warning shown', async () => {
    commitBody = { movedCount: 1, failedCount: 0, results: [{ id: 'visit-1', ok: true, smsSent: true }] };
    const onDone = vi.fn();
    await move(onDone);
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(onDone.mock.calls[0][0]).toMatchObject({ summary: expect.stringMatching(/^Moved 1 stop to Fri, Jan 2.*customer texted$/), notTexted: false });
    expect(screen.queryByText(/NOT texted/)).not.toBeInTheDocument();
  });
});

// "Let the customer pick a day" on the dispatch sheet.
const customerPick = {
  available: true,
  pickBy: '2099-01-03T01:00:00.000Z',
  pickByLabel: 'Wed 8 PM',
  previewByReason: {
    weather_rain: 'Hi Fixture, rain is moving in.\nPick a new day: [link]',
    running_late: 'Hi Fixture, we are running late.',
  },
  segments: { count: 2, remaining: 31 },
};
const todayRow = { kind: 'same_day', date: '2099-01-01', window: { start: '14:00', end: '15:00' }, display: 'Today, 2:00 PM-3:00 PM' };
const picks = () => fetchMock.mock.calls.filter(([path, init]) => String(path).endsWith('/customer-pick') && init?.method === 'POST');

async function openPick(extra = {}) {
  optionsExtra = { sameDay: [todayRow], remainingRouteCount: 2, customerPick, extraReasonsEnabled: true, ...extra };
  const onDone = vi.fn();
  const onClose = vi.fn();
  render(<RainOutSheet service={{ id: 'visit-1', customerName: 'Fixture Customer' }} onClose={onClose} onDone={onDone} />);
  await screen.findByText('Today, 2:00 PM');
  return { onDone, onClose };
}

describe('RainOutSheet: let the customer pick a day', () => {
  it('renders exactly as before when the options carry no customerPick', async () => {
    optionsExtra = { sameDay: [todayRow] };
    render(<RainOutSheet service={{ id: 'visit-1', customerName: 'Fixture Customer' }} onClose={vi.fn()} onDone={vi.fn()} />);
    await screen.findByText('Today, 2:00 PM');
    expect(screen.getByText(/Fri, Jan 2, 9:00 AM/)).toBeInTheDocument();
    expect(screen.queryByText(/pick a day/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Other time' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Move appointment' })).toBeInTheDocument();
  });

  it('swaps the day rows for one pick row and keeps the same-day rows and Custom time', async () => {
    await openPick();
    expect(screen.queryByText(/Fri, Jan 2/)).not.toBeInTheDocument();
    expect(screen.getByText('Let Fixture pick a day')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Let Fixture pick a day · by Wed 8 PM' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Other time' })).toBeInTheDocument();
    // Still on the same-day row: the usual controls stay and there is no swap button.
    expect(screen.getByRole('group', { name: 'Which stops to move' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Pick a day myself/ })).not.toBeInTheDocument();
  });

  it('hides scope, the text choice and the note while picked; open times show only for Other time', async () => {
    await openPick();
    expect(screen.queryByTestId('open-times-box')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Other time' }));
    expect(screen.getByTestId('open-times-box')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Let Fixture pick a day'));
    expect(screen.queryByRole('group', { name: 'Which stops to move' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Don\u2019t text' })).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByTestId('open-times-box')).not.toBeInTheDocument();
    // No preview of the text (owner 2026-12-26).
    expect(screen.queryByText(/rain is moving in/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Text Fixture to pick a day' })).toBeEnabled();
  });

  it('drops the pick row for the Custom message reason and brings the day rows back', async () => {
    await openPick({ customReasonEnabled: true, customCompose: { enabled: true } });
    fireEvent.click(screen.getByText('Let Fixture pick a day'));
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'custom' } });
    expect(screen.queryByText('Let Fixture pick a day')).not.toBeInTheDocument();
    expect(screen.getByText(/Fri, Jan 2, 9:00 AM/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Move appointment' })).toBeInTheDocument();
  });

  it('posts the hand-off, shows the toast and closes through the parent on success', async () => {
    pickBody = { status: 200, body: { ok: true, dueDate: '2099-01-03', pickBy: customerPick.pickBy, textSent: true } };
    const { onDone } = await openPick();
    fireEvent.click(screen.getByText('Let Fixture pick a day'));
    fireEvent.click(screen.getByRole('button', { name: 'Text Fixture to pick a day' }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(picks()).toHaveLength(1);
    expect(String(picks()[0][0])).toMatch(/\/admin\/dispatch\/visit-1\/customer-pick$/);
    expect(JSON.parse(picks()[0][1].body)).toEqual({ reasonCode: 'weather_rain' });
    expect(showScheduleSaveNotice).toHaveBeenCalledWith('Texted Fixture to pick a day.');
    expect(onDone.mock.calls[0][0]).toMatchObject({ movedCount: 1, notTexted: false, failedCount: 0, overlapCount: 0 });
    expect(fetchMock.mock.calls.some(([path]) => String(path).endsWith('/rain-out'))).toBe(false);
  });

  it('keeps the sheet open with the follow-up when the customer was not texted', async () => {
    pickBody = { status: 200, body: { ok: true, dueDate: '2099-01-03', pickBy: customerPick.pickBy, textSent: false } };
    const { onDone } = await openPick();
    fireEvent.click(screen.getByText('Let Fixture pick a day'));
    fireEvent.click(screen.getByRole('button', { name: 'Text Fixture to pick a day' }));
    expect(await screen.findByText('Handed off, but Fixture was NOT texted — call them so they can pick a time.')).toBeInTheDocument();
    expect(onDone).toHaveBeenCalledWith(expect.objectContaining({ notTexted: true }));
    expect(screen.getByRole('button', { name: 'Sent' })).toBeDisabled();
  });

  it('shows the server refusal and leaves the button ready', async () => {
    pickBody = { status: 409, body: { error: 'Already handed off', reason: 'already_pending' } };
    await openPick();
    fireEvent.click(screen.getByText('Let Fixture pick a day'));
    fireEvent.click(screen.getByRole('button', { name: 'Text Fixture to pick a day' }));
    expect(await screen.findByText('Already handed off')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Text Fixture to pick a day' })).toBeEnabled();
  });

  it('opens with the hand-off only for a technician whose Can move visits switch is off (403 customerPickOnly)', async () => {
    optionsRefusal = { error: 'Ask the office to move this visit.', code: 'move_not_allowed', customerPickOnly: true, customerPick };
    pickBody = { status: 200, body: { ok: true, dueDate: '2099-01-03', pickBy: customerPick.pickBy, textSent: true } };
    const onDone = vi.fn();
    render(<RainOutSheet service={{ id: 'visit-1', customerName: 'Fixture Customer' }} onClose={vi.fn()} onDone={onDone} />);
    expect(await screen.findByText('Let Fixture pick a day')).toBeInTheDocument();
    expect(screen.getByText('Moving this visit to a set time needs the office.')).toBeInTheDocument();
    expect(screen.queryByText('Ask the office to move this visit.')).not.toBeInTheDocument();
    expect(screen.queryByText('Custom time')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Move appointment' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Text Fixture to pick a day' }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(picks()).toHaveLength(1);
    expect(fetchMock.mock.calls.some(([path]) => String(path).endsWith('/rain-out'))).toBe(false);
  });

  it("keeps today's error box for a 403 that is not a pick-only refusal", async () => {
    optionsRefusal = { error: 'Ask the office to move this visit.', code: 'move_not_allowed' };
    render(<RainOutSheet service={{ id: 'visit-1', customerName: 'Fixture Customer' }} onClose={vi.fn()} onDone={vi.fn()} />);
    expect(await screen.findByText('Ask the office to move this visit.')).toBeInTheDocument();
    expect(screen.queryByText(/pick a day/i)).not.toBeInTheDocument();
  });
});

// Keep rain-OK stops: the server filters the rest-of-route list for a
// rain move only, so the sheet says which kind of move it is previewing.
describe('RainOutSheet: reason reaches the route preview', () => {
  const optionCalls = () => fetchMock.mock.calls.map(([path]) => String(path)).filter((path) => path.split('?')[0].endsWith('/rain-out-options'));
  const checkBodies = () => fetchMock.mock.calls
    .filter(([path]) => String(path).endsWith('/rain-out/target-check'))
    .map(([, init]) => JSON.parse(init.body));

  it('asks for the rain list first, refetches only when the reason crosses rain / not rain, and keeps the slot', async () => {
    optionsExtra = { extraReasonsEnabled: true, remainingRouteCount: 2 };
    render(<RainOutSheet service={{ id: 'visit-1', customerName: 'Fixture Customer' }} onClose={vi.fn()} onDone={vi.fn()} />);
    const move = await screen.findByRole('button', { name: 'Move appointment' });
    await waitFor(() => expect(move).toBeEnabled());
    expect(optionCalls()).toEqual(['/api/admin/dispatch/visit-1/rain-out-options?reasonCode=weather_rain']);

    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'running_late' } });
    await waitFor(() => expect(optionCalls()).toHaveLength(2));
    expect(optionCalls()[1]).toBe('/api/admin/dispatch/visit-1/rain-out-options');
    // Another non-rain reason: same list, no new request.
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'equipment_issue' } });
    // Back to rain: asks for the rain list again; the picked slot stays picked.
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'weather_rain' } });
    await waitFor(() => expect(optionCalls()).toHaveLength(3));
    expect(optionCalls()[2]).toBe('/api/admin/dispatch/visit-1/rain-out-options?reasonCode=weather_rain');
    expect(screen.getByRole('button', { name: 'Move appointment' })).toBeEnabled();
  });

  it('sends the picked reason with every target-check', async () => {
    optionsExtra = { extraReasonsEnabled: true, remainingRouteCount: 2 };
    render(<RainOutSheet service={{ id: 'visit-1', customerName: 'Fixture Customer' }} onClose={vi.fn()} onDone={vi.fn()} />);
    await screen.findByRole('button', { name: 'Move appointment' });
    await waitFor(() => expect(checkBodies().length).toBeGreaterThan(0), { timeout: 3000 });
    expect(checkBodies().at(-1)).toMatchObject({ reasonCode: 'weather_rain', target: { date: '2099-01-02' } });

    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'tech_emergency' } });
    await waitFor(() => expect(checkBodies().at(-1)).toMatchObject({ reasonCode: 'tech_emergency' }), { timeout: 3000 });
  });
});

// A reason that crosses rain / not rain loads a different rest-of-route list.
// Until it arrives (or when it fails) the old count belongs to the other bucket,
// so a rest-of-route Move stays locked; this stop alone never waits on it.
describe('RainOutSheet: rest of route waits for the list of the new reason', () => {
  const NOT_RAIN_URL = '/api/admin/dispatch/visit-1/rain-out-options';
  async function openWithRoute() {
    optionsExtra = { extraReasonsEnabled: true, remainingRouteCount: 2 };
    render(<RainOutSheet service={{ id: 'visit-1', customerName: 'Fixture Customer' }} onClose={vi.fn()} onDone={vi.fn()} />);
    const move = await screen.findByRole('button', { name: /^Move/ });
    await waitFor(() => expect(move).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Rest of route (3 stops)' }));
  }
  const reroute = (handler) => {
    const base = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (url, init) => (String(url) === NOT_RAIN_URL ? handler() : base(url, init)));
  };

  it('names how many stops move, and that their customers are texted', async () => {
    await openWithRoute();
    expect(screen.getByRole('button', { name: 'Move 3 stops' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Text customers' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Only this stop' }));
    expect(screen.getByRole('button', { name: 'Move appointment' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Text customer' })).toBeInTheDocument();
  });

  it('locks a rest-of-route Move at once and unlocks it when the new list arrives', async () => {
    await openWithRoute();
    let release;
    reroute(() => new Promise((resolve) => { release = () => resolve(json({
      sameDay: [], days: [{ kind: 'day', date: '2099-01-02', window: { start: '09:00', end: '10:00' }, display: 'Fri, Jan 2, 9:00 AM-10:00 AM' }],
      service: { window: { start: '10:00', end: '11:00' } }, remainingRouteCount: 3, extraReasonsEnabled: true,
    })); }));
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'tech_emergency' } });
    expect(screen.getByRole('button', { name: /^Move/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Rest of route' })).toBeInTheDocument();
    // This stop alone does not wait on the route list.
    fireEvent.click(screen.getByRole('button', { name: 'Only this stop' }));
    expect(screen.getByRole('button', { name: /^Move/ })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: /^Rest of route/ }));
    expect(screen.getByRole('button', { name: /^Move/ })).toBeDisabled();
    release();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Rest of route (4 stops)' })).toBeInTheDocument());
    expect(screen.getByRole('button', { name: /^Move/ })).toBeEnabled();
  });

  it('shows Retry when the refetch fails, keeps the route Move locked, and unlocks on a good retry', async () => {
    await openWithRoute();
    let fail = true;
    reroute(() => (fail
      ? { ok: false, status: 500, json: async () => ({ error: 'boom' }) }
      : json({
        sameDay: [], days: [{ kind: 'day', date: '2099-01-02', window: { start: '09:00', end: '10:00' }, display: 'Fri, Jan 2, 9:00 AM-10:00 AM' }],
        service: { window: { start: '10:00', end: '11:00' } }, remainingRouteCount: 3, extraReasonsEnabled: true,
      })));
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'tech_emergency' } });
    expect(await screen.findByText(/Could not refresh the rest of the route/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Move/ })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Only this stop' }));
    expect(screen.getByRole('button', { name: /^Move/ })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: /^Rest of route/ }));
    expect(screen.getByRole('button', { name: /^Move/ })).toBeDisabled();

    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByText(/Could not refresh the rest of the route/)).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Rest of route (4 stops)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Move/ })).toBeEnabled();
  });

  it('drops a rest-of-route pick when the new list has no other stop, so this stop alone stays reachable', async () => {
    await openWithRoute();
    let rainFails = false;
    const base = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (url, init) => {
      if (String(url) === NOT_RAIN_URL) {
        return json({
          sameDay: [], days: [{ kind: 'day', date: '2099-01-02', window: { start: '09:00', end: '10:00' }, display: 'Fri, Jan 2, 9:00 AM-10:00 AM' }],
          service: { window: { start: '10:00', end: '11:00' } }, remainingRouteCount: 0, extraReasonsEnabled: true,
        });
      }
      if (rainFails && String(url) === `${NOT_RAIN_URL}?reasonCode=weather_rain`) return { ok: false, status: 500, json: async () => ({ error: 'boom' }) };
      return base(url, init);
    });
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'tech_emergency' } });
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Rest of route/ })).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: /^Move/ })).toBeEnabled();

    // Back to rain with a failing refetch: the move is this stop alone, so it is not locked.
    rainFails = true;
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'weather_rain' } });
    expect(await screen.findByText(/Could not refresh the rest of the route/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Move/ })).toBeEnabled();
  });
});

describe('RainOutSheet: SWFL weather options and live SMS preview', () => {
  it('lists all 7 SWFL weather reasons, shows no text preview, and asks for the length only once a note is typed', async () => {
    optionsExtra = { service: { window: { start: '10:00', end: '11:00' }, hasPhone: true } };
    const base = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (url, init) => {
      if (String(url).endsWith('/rain-out/sms-preview')) {
        const body = JSON.parse(init.body);
        return json({
          ok: true,
          segments: 1,
          maxSegments: 2,
          withinCap: true,
          remaining: 150,
          encoding: 'GSM_7',
          previewBody: `Hi Fixture, Waves moved your Quarterly Pest Control Service due to ${body.reasonCode}. Change time: portal.wavespestcontrol.com/l/xxxxxxxxxx`,
        });
      }
      return base(url, init);
    });

    render(<RainOutSheet service={{ id: 'visit-1', customerName: 'Fixture Customer' }} onClose={vi.fn()} onDone={vi.fn()} />);
    await screen.findByRole('button', { name: 'Move appointment' });

    const reasonSelect = screen.getByLabelText('Reason');
    const optionValues = Array.from(reasonSelect.querySelectorAll('option')).map((o) => o.value);
    expect(optionValues).toEqual([
      'weather_rain',
      'weather_lightning',
      'weather_flood',
      'weather_tropical',
      'weather_hurricane',
      'weather_wind',
      'weather_heat',
    ]);

    const lengthChecks = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/rain-out/sms-preview'));
    // The overlap check waits as long, so by its call a length check would have gone out too.
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/rain-out/target-check'))).toBe(true));
    expect(lengthChecks()).toHaveLength(0);
    fireEvent.change(screen.getByLabelText('Note to Fixture'), { target: { value: 'See you soon!' } });
    await waitFor(() => expect(lengthChecks()).toHaveLength(1));
    expect(screen.queryByText(/Hi Fixture, Waves moved/)).not.toBeInTheDocument();
  });

  it('sends no text and no note once Don\u2019t text is pressed', async () => {
    commitBody = { movedCount: 1, failedCount: 0, results: [{ id: 'visit-1', ok: true, smsSent: false }] };
    render(<RainOutSheet service={{ id: 'visit-1', customerName: 'Fixture Customer' }} onClose={vi.fn()} onDone={vi.fn()} />);
    const button = await screen.findByRole('button', { name: 'Move appointment' });
    expect(screen.getByRole('button', { name: 'Text customer' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.change(screen.getByLabelText('Note to Fixture'), { target: { value: 'See you soon!' } });
    fireEvent.click(screen.getByRole('button', { name: 'Don\u2019t text' }));
    expect(screen.queryByLabelText('Note to Fixture')).not.toBeInTheDocument();
    fireEvent.click(button);
    const sent = () => fetchMock.mock.calls.find(([url, init]) => String(url).endsWith('/rain-out') && init?.method === 'POST');
    await waitFor(() => expect(sent()).toBeTruthy());
    const body = JSON.parse(sent()[1].body);
    expect(body).toMatchObject({ scope: 'job', notifyCustomer: false });
    expect(body).not.toHaveProperty('customerNote');
  });

  it('offers Tech sick and Tech injury when extraReasonsEnabled is on, and allows route scope', async () => {
    optionsExtra = { extraReasonsEnabled: true, remainingRouteCount: 2, service: { window: { start: '10:00', end: '11:00' }, hasPhone: true } };
    const base = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (url, init) => {
      if (String(url).endsWith('/rain-out/sms-preview')) {
        return json({
          ok: true,
          segments: 1,
          maxSegments: 2,
          withinCap: true,
          remaining: 150,
          encoding: 'GSM_7',
          previewBody: 'Hi Fixture, Waves moved your Quarterly Pest Control Service to Fri, Jun 12 (10 AM - 12 PM) because your technician is unavailable today. Change time: portal.wavespestcontrol.com/l/xxxxxxxxxx',
        });
      }
      return base(url, init);
    });

    render(<RainOutSheet service={{ id: 'visit-1', customerName: 'Fixture Customer' }} onClose={vi.fn()} onDone={vi.fn()} />);
    await screen.findByRole('button', { name: 'Move appointment' });

    const reasonSelect = screen.getByLabelText('Reason');
    const labels = Array.from(reasonSelect.querySelectorAll('option')).map((o) => [o.value, o.textContent]);
    expect(labels).toContainEqual(['tech_sick', 'Tech sick']);
    expect(labels).toContainEqual(['tech_injury', 'Tech injury']);

    for (const code of ['tech_sick', 'tech_injury']) {
      fireEvent.change(reasonSelect, { target: { value: code } });
      expect(await screen.findByRole('button', { name: 'Rest of route (3 stops)' })).toBeInTheDocument();
    }
  });

  it('never locks Move on a blank-note preset move even if preview reports withinCap:false (e.g. UCS-2 name), but locks when a note exceeds the cap', async () => {
    optionsExtra = { service: { window: { start: '10:00', end: '11:00' }, hasPhone: true } };
    const base = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (url, init) => {
      if (String(url).endsWith('/rain-out/sms-preview')) {
        return json({
          ok: true,
          segments: 3,
          maxSegments: 2,
          withinCap: false,
          remaining: -12,
          encoding: 'UCS_2',
          previewBody: 'Hi José, Waves moved your Quarterly Pest Control Service to Fri, Jan 2, 9:00 AM - 11:00 AM due to rain. Change time: portal.wavespestcontrol.com/l/xxxxxxxxxx',
        });
      }
      return base(url, init);
    });

    render(<RainOutSheet service={{ id: 'visit-1', customerName: 'José Customer' }} onClose={vi.fn()} onDone={vi.fn()} />);
    const moveBtn = await screen.findByRole('button', { name: 'Move appointment' });
    // Blank note + preset reason -> Move stays enabled.
    expect(moveBtn).toBeEnabled();

    // Typing a note while withinCap is false locks Move so dispatch trims the note first.
    fireEvent.change(screen.getByLabelText('Note to José'), { target: { value: 'See you soon!' } });
    await waitFor(() => expect(moveBtn).toBeDisabled());
    expect(screen.getByRole('alert')).toHaveTextContent('Too long by 12 characters.');
  });
});
