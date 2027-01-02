// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ScheduleAccessLine, ScheduleAccessSection } from './ScheduleAccess';

const json = (status, body) => ({ ok: status < 400, status, json: async () => body, clone() { return this; }, text: async () => JSON.stringify(body), headers: { get: () => null } });

const SERVICE = {
  id: 'visit-1',
  neighborhoodGateActions: true,
  propertyAlerts: [
    { type: 'gate', text: 'Gate: #4821 (neighborhood)', neighborhoodEntryId: 'entry-1', neighborhoodEntryCode: '#4821', reportedWrong: false },
    { type: 'gate', text: 'Lockbox: 2468' },
    { type: 'pet', text: '1 dog' },
  ],
};

beforeEach(() => {
  localStorage.setItem('waves_admin_token', 'test-token');
  global.fetch = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ScheduleAccessLine', () => {
  it('shows every code of the stop on one line, tagged, and nothing else from the alerts', () => {
    render(<ScheduleAccessLine service={SERVICE} />);
    const line = screen.getByTestId('schedule-access-line');
    expect(line).toHaveTextContent('Gate#4821neighborhood·Lockbox2468');
    expect(line).not.toHaveTextContent('dog');
  });

  it('says "confirm on site" for a neighborhood code nobody has confirmed', () => {
    render(<ScheduleAccessLine service={{ ...SERVICE, propertyAlerts: [{ type: 'gate', text: 'Gate: #2424 (neighborhood, confirm on site)' }] }} />);
    expect(screen.getByTestId('schedule-access-line')).toHaveTextContent('Gate#2424confirm on site');
  });

  it('draws nothing when the stop has no code', () => {
    const { container } = render(<ScheduleAccessLine service={{ ...SERVICE, propertyAlerts: [{ type: 'pet', text: '1 dog' }] }} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('ScheduleAccessSection (Details)', () => {
  it('lists the lines and the accepted codes the lines do not show', async () => {
    fetch.mockResolvedValueOnce(json(200, { accessCodes: [
      { id: 'c1', kind: 'door', code: '1357', instructions: null, life: 'standing' },
      { id: 'c2', kind: 'lockbox', code: '2468', instructions: null, life: 'standing', profileBacked: true },
      { id: 'c3', kind: 'pass', code: null, instructions: 'Show https://pass.example.invalid/x at the gate', life: 'standing' },
    ] }));
    render(<ScheduleAccessSection service={SERVICE} variant="sheet" actions />);
    expect(fetch).toHaveBeenCalledWith('/api/admin/access-codes/visits/visit-1', expect.anything());
    const section = await screen.findByText('Door or lock');
    expect(section).toBeInTheDocument();
    expect(screen.getByText('1357')).toBeInTheDocument();
    // The lockbox line already shows 2468: the accepted row is not repeated.
    expect(screen.getAllByText('2468')).toHaveLength(1);
    expect(screen.getByRole('link', { name: 'Open visitor pass' })).toHaveAttribute('href', 'https://pass.example.invalid/x');
    expect(screen.getByText('Gate · neighborhood')).toBeInTheDocument();
  });

  it('shows the lines alone when the accepted codes answer 404', async () => {
    fetch.mockResolvedValueOnce(json(404, { error: 'Not found' }));
    render(<ScheduleAccessSection service={SERVICE} variant="sheet" actions />);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(screen.getByText('#4821')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('says so when the accepted codes fail to load, and tries again', async () => {
    fetch.mockResolvedValueOnce(json(500, { error: 'Request failed' }));
    render(<ScheduleAccessSection service={SERVICE} variant="sheet" actions />);
    expect(await screen.findByRole('alert')).toHaveTextContent("Could not load this stop's accepted codes.");
    fetch.mockResolvedValueOnce(json(200, { accessCodes: [] }));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('reports a wrong code only after the in-page confirm, then shows the fresh row', async () => {
    fetch.mockResolvedValueOnce(json(200, { accessCodes: [] }));
    const fresh = { ...SERVICE, propertyAlerts: [{ type: 'gate', text: 'Gate: #4821 (neighborhood)', neighborhoodEntryId: 'entry-1', neighborhoodEntryCode: '#4821', reportedWrong: true, failedHere: true }] };
    const onChanged = vi.fn().mockResolvedValue(fresh);
    render(<ScheduleAccessSection service={SERVICE} variant="sheet" actions onChanged={onChanged} />);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: 'Wrong code' }));
    expect(screen.getByRole('group', { name: 'Confirm wrong code' })).toHaveTextContent('Report #4821 as not working? The office will check it.');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(fetch).toHaveBeenCalledTimes(1);

    fetch.mockResolvedValueOnce(json(200, { ok: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Wrong code' }));
    fireEvent.click(screen.getByRole('button', { name: 'Report' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(
      '/api/admin/neighborhood-access/visits/visit-1/entries/entry-1/wrong',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ code: '#4821' }) }),
    ));
    expect(await screen.findByRole('status')).toHaveTextContent('Reported. The office will check that code.');
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Reported wrong')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Wrong code' })).not.toBeInTheDocument();
  });

  it('a code reported wrong from another stop says so and can still be reported from this one', async () => {
    fetch.mockResolvedValueOnce(json(200, { accessCodes: [] }));
    const service = { ...SERVICE, propertyAlerts: [{ type: 'gate', text: 'Gate: #4821 (neighborhood, confirm on site)', neighborhoodEntryId: 'entry-1', neighborhoodEntryCode: '#4821', reportedWrong: true }] };
    render(<ScheduleAccessSection service={service} variant="sheet" actions />);
    expect(screen.getByText('Gate · reported wrong')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Wrong code' })).toBeEnabled();
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  });

  it('offers Worked only where the neighborhood has two codes, and saves it in one tap', async () => {
    fetch.mockResolvedValueOnce(json(200, { accessCodes: [] }));
    const two = { ...SERVICE, propertyAlerts: [...SERVICE.propertyAlerts, { type: 'gate', text: 'Service gate: 9090 (neighborhood)', neighborhoodEntryId: 'entry-2', neighborhoodEntryCode: '9090', reportedWrong: false }] };
    const swapped = { ...two, propertyAlerts: [two.propertyAlerts[3], ...SERVICE.propertyAlerts] };
    const onChanged = vi.fn().mockResolvedValue(swapped);
    const { unmount } = render(<ScheduleAccessSection service={SERVICE} variant="sheet" actions onChanged={onChanged} />);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('button', { name: /worked/ })).not.toBeInTheDocument();
    unmount();

    fetch.mockResolvedValueOnce(json(200, { accessCodes: [] }));
    render(<ScheduleAccessSection service={two} variant="sheet" actions onChanged={onChanged} />);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    fetch.mockResolvedValueOnce(json(200, { id: 'entry-2', status: 'active' }));
    fireEvent.click(screen.getByRole('button', { name: '9090 worked' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Saved. That code is shown first from now on.');
    expect(fetch).toHaveBeenLastCalledWith(
      '/api/admin/neighborhood-access/visits/visit-1/entries/entry-2/worked',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ code: '9090' }) }),
    );
    expect(screen.getAllByRole('button', { name: /worked/ }).map((b) => b.getAttribute('aria-label'))).toEqual(['9090 worked', '#4821 worked']);
  });

  it("adds a gate code to the stop's neighborhood", async () => {
    fetch.mockResolvedValueOnce(json(200, { accessCodes: [] }));
    const onChanged = vi.fn().mockResolvedValue(null);
    render(<ScheduleAccessSection service={SERVICE} variant="sheet" actions onChanged={onChanged} />);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: 'Add gate code' }));
    const save = screen.getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Neighborhood gate code'), { target: { value: ' #7777 ' } });
    fetch.mockResolvedValueOnce(json(201, { ok: true }));
    fireEvent.click(save);
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(
      '/api/admin/neighborhood-access/visits/visit-1/entries',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ code: '#7777' }) }),
    ));
    expect(await screen.findByRole('status')).toHaveTextContent("Saved to this neighborhood's gate codes.");
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(screen.queryByLabelText('Neighborhood gate code')).not.toBeInTheDocument();
  });

  it('says a code went to the home when the stop is in no neighborhood', async () => {
    fetch.mockResolvedValueOnce(json(200, { accessCodes: [] }));
    render(<ScheduleAccessSection service={SERVICE} variant="sheet" actions onChanged={vi.fn().mockResolvedValue(null)} />);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: 'Add gate code' }));
    fireEvent.change(screen.getByLabelText('Neighborhood gate code'), { target: { value: '7777' } });
    fetch.mockResolvedValueOnce(json(201, { status: 'active', scope: 'home' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Saved to this home.');
  });

  it("shows the server's refusal and refreshes when the code changed under the screen", async () => {
    fetch.mockResolvedValueOnce(json(200, { accessCodes: [] }));
    const onChanged = vi.fn().mockResolvedValue(null);
    render(<ScheduleAccessSection service={SERVICE} variant="sheet" actions onChanged={onChanged} />);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    fetch.mockResolvedValueOnce(json(409, { error: 'That code was changed. Check your route for the new one.', code: 'entry_changed' }));
    fireEvent.click(screen.getByRole('button', { name: 'Wrong code' }));
    fireEvent.click(screen.getByRole('button', { name: 'Report' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('That code was changed. Check your route for the new one.');
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('offers no actions where the stop cannot take them', async () => {
    fetch.mockResolvedValueOnce(json(200, { accessCodes: [] }));
    const plain = { ...SERVICE, neighborhoodGateActions: undefined, propertyAlerts: [{ type: 'gate', text: 'Gate: 1234' }] };
    render(<ScheduleAccessSection service={plain} variant="sheet" actions />);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(screen.getByText('1234')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Wrong code' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add gate code' })).not.toBeInTheDocument();
  });

});

describe('ScheduleAccessSection (when a code last worked)', () => {
  afterEach(() => vi.useRealTimers());

  it('shows the day in Details under a code that worked, and nothing under one nobody marked', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-02T15:00:00Z') });
    fetch.mockResolvedValue(json(404, {}));
    const code = (id, value, neighborhoodLastWorkedAt) => ({ type: 'gate', text: `Gate: ${value} (neighborhood)`, neighborhoodEntryId: id, neighborhoodEntryCode: value, neighborhoodLastWorkedAt });
    render(<ScheduleAccessSection service={{ ...SERVICE, propertyAlerts: [code('a', '1111', '2027-01-01T15:00:00Z'), code('b', '2222', '2026-12-12T15:00:00Z'), code('c', '3333')] }} variant="sheet" actions />);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(screen.getAllByText(/^Worked ./).map((line) => line.textContent)).toEqual(['Worked yesterday', 'Worked Dec 12, 2026']);
  });
});

describe('ScheduleAccessSection (Report gate issue)', () => {
  const GATED = {
    id: 'visit-7',
    propertyAlerts: [],
    gateGuidance: { neighborhoodId: 'nb-7', entryGate: { id: 'g-7', label: 'North Gate' }, exitGate: null, insideTrack: [] },
  };

  it('offers Report gate issue on a gated stop and posts the report for its entry gate', async () => {
    fetch.mockResolvedValueOnce(json(404, {}));
    fetch.mockResolvedValueOnce(json(201, { id: 'obs-1' }));
    render(<ScheduleAccessSection service={GATED} variant="sheet" actions />);
    fireEvent.click(screen.getByRole('button', { name: 'Report gate issue' }));
    fireEvent.change(screen.getByLabelText('Gate issue type'), { target: { value: 'closed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledWith('/api/admin/community-gates/visits/visit-7/report', expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ outcome: 'closed', direction: 'report', gateId: 'g-7' }),
      }));
    });
    expect(await screen.findByText(/Reported gate issue/i)).toBeInTheDocument();
  });

  it('Resident only is one tap: it sends where the phone stands and no gate id, so the gate the visit was sent to is not blamed', async () => {
    fetch.mockResolvedValueOnce(json(404, {}));
    fetch.mockResolvedValue(json(201, {}));
    const geo = { getCurrentPosition: (ok) => ok({ coords: { latitude: 27.4701234, longitude: -82.4301234 } }) };
    Object.defineProperty(navigator, 'geolocation', { configurable: true, value: geo });
    render(<ScheduleAccessSection service={GATED} variant="sheet" actions />);
    fireEvent.click(screen.getByRole('button', { name: 'Resident only' }));
    expect(await screen.findByText('Gate blocked for everyone. Office notified.')).toBeInTheDocument();
    expect(fetch).toHaveBeenLastCalledWith('/api/admin/community-gates/visits/visit-7/report', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ outcome: 'resident_only', direction: 'report', lat: 27.470123, lng: -82.430123 }),
    }));

    // No location: the office still hears of it, and the words do not claim a gate was blocked.
    geo.getCurrentPosition = (_ok, fail) => fail(new Error('denied'));
    fireEvent.click(screen.getByRole('button', { name: 'Resident only' }));
    expect(await screen.findByText('Office notified. No location, so no gate was blocked.')).toBeInTheDocument();
    expect(fetch).toHaveBeenLastCalledWith('/api/admin/community-gates/visits/visit-7/report', expect.objectContaining({
      body: JSON.stringify({ outcome: 'resident_only', direction: 'report' }),
    }));
    delete navigator.geolocation;
  });

  it('does not offer it on an ungated stop or in the read-only panel', async () => {
    fetch.mockResolvedValue(json(404, {}));
    render(<ScheduleAccessSection service={SERVICE} variant="sheet" actions />);
    expect(screen.queryByRole('button', { name: 'Report gate issue' })).toBeNull();
    cleanup();
    render(<ScheduleAccessSection service={GATED} variant="panel" actions />);
    expect(screen.queryByRole('button', { name: 'Report gate issue' })).toBeNull();
  });
});

describe('ScheduleAccessSection (desktop panel)', () => {
  it('shows the codes read only', async () => {
    fetch.mockResolvedValueOnce(json(200, { accessCodes: [{ id: 'c1', kind: 'call_box', code: '102', instructions: null, life: 'standing' }] }));
    render(<ScheduleAccessSection service={SERVICE} variant="panel" />);
    expect(screen.getByText('Access')).toBeInTheDocument();
    expect(screen.getByText('#4821')).toBeInTheDocument();
    expect(await screen.findByText('Call box')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});
