// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockAdminFetch } = vi.hoisted(() => ({ mockAdminFetch: vi.fn() }));
vi.mock('../../lib/adminFetch', () => ({ adminFetch: mockAdminFetch }));

import GateNavigationPanel from './GateNavigationPanel';

const GATED_SERVICE = {
  id: 'visit-1',
  address: '4100 Synthetic Cove Way, Bradenton, FL 34211',
  propertyAlerts: [{ type: 'gate', text: 'Main Gate: 1234 (neighborhood)' }],
  gateGuidance: {
    neighborhoodId: 'nb-1',
    entryGate: {
      id: 'g-entry', label: 'South Visitor Guardhouse', accessKind: 'guardhouse',
      lat: 27.4512, lng: -82.4112, laneNote: 'Stay in right visitor lane',
    },
    exitGate: {
      id: 'g-exit', label: 'South Automatic Exit', accessKind: 'open_exit',
      lat: 27.4508, lng: -82.4109, laneNote: 'Sensor opens automatically',
    },
    hasRestrictedExit: true,
    insideTrack: [[27.4512, -82.4112], [27.4525, -82.412], [27.454, -82.413]],
  },
};

beforeEach(() => { mockAdminFetch.mockReset(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('GateNavigationPanel', () => {
  it('renders nothing for normal ungated stops', () => {
    const { container } = render(<GateNavigationPanel service={{ id: 'v-plain', address: '123 Main St' }} />);
    expect(container.firstChild).toBeNull();
  });

  it('renders gate-first CTA without waypoints, direct-to-house fallback, exit link, and offline SVG track', () => {
    render(<GateNavigationPanel service={GATED_SERVICE} />);
    const gateLink = screen.getByRole('link', { name: /Drive to Visitor Gate/i });
    expect(gateLink).toHaveAttribute('href', 'https://www.google.com/maps/dir/?api=1&destination=27.4512%2C-82.4112&travelmode=driving');
    expect(gateLink.getAttribute('href')).not.toContain('waypoints=');

    expect(screen.getByRole('link', { name: 'Direct to house' }))
      .toHaveAttribute('href', 'https://www.google.com/maps/dir/?api=1&destination=4100%20Synthetic%20Cove%20Way%2C%20Bradenton%2C%20FL%2034211&travelmode=driving');
    expect(screen.getByRole('link', { name: 'Drive to Exit Gate' }))
      .toHaveAttribute('href', 'https://www.google.com/maps/dir/?api=1&destination=27.4508%2C-82.4109&travelmode=driving');

    fireEvent.click(screen.getByRole('button', { name: /Guide inside \(offline\)/i }));
    expect(screen.getByTestId('inside-track-svg')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /Recorded path from South Visitor Guardhouse to house/i })).toBeInTheDocument();
  });

  it('leads with the visitor gate and keeps the straight-to-house link last and quiet when a gate is known', () => {
    render(<GateNavigationPanel service={GATED_SERVICE} />);
    const gate = screen.getByRole('link', { name: /Drive to Visitor Gate/i });
    const guide = screen.getByRole('button', { name: /Guide inside \(offline\)/i });
    const house = screen.getByRole('link', { name: 'Direct to house' });
    expect(gate.compareDocumentPosition(guide) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(guide.compareDocumentPosition(house) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(gate).toHaveClass('ui-btn-primary');
    expect(house).not.toHaveClass('ui-btn-primary');
  });

  it('shows same-community banner and routes directly to house when consecutive stops share a community', () => {
    render(<GateNavigationPanel service={GATED_SERVICE} sameCommunity />);
    expect(screen.getByText(/Same community — stay inside, 0 gates/i)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Drive to Visitor Gate/i })).toBeNull();
    expect(screen.getByRole('link', { name: 'Drive to house' })).toHaveClass('ui-btn-primary');
  });

  it('submits a parked gate issue report to POST /admin/community-gates/visits/:id/report', async () => {
    mockAdminFetch.mockResolvedValueOnce({ ok: true, status: 201, json: async () => ({ id: 'obs-1', status: 'disputed' }) });
    render(<GateNavigationPanel service={GATED_SERVICE} />);

    fireEvent.click(screen.getByRole('button', { name: 'Report gate issue' }));
    fireEvent.change(screen.getByLabelText('Gate issue type'), { target: { value: 'closed' } });
    fireEvent.change(screen.getByLabelText('Gate issue note'), { target: { value: 'Construction barrier' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send report' }));

    await waitFor(() => {
      expect(mockAdminFetch).toHaveBeenCalledWith(
        '/admin/community-gates/visits/visit-1/report',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ outcome: 'closed', direction: 'report', note: 'Construction barrier', gateId: 'g-entry' }),
        }),
      );
    });
    expect(await screen.findByText(/Reported gate issue/i)).toBeInTheDocument();
  });

  it('speaks the gate brief when Web Speech is available and hides the button when unavailable', () => {
    const speak = vi.fn();
    const cancel = vi.fn();
    function MockUtterance(text) { this.text = text; }
    window.speechSynthesis = { speak, cancel };
    window.SpeechSynthesisUtterance = MockUtterance;

    render(<GateNavigationPanel service={GATED_SERVICE} />);
    fireEvent.click(screen.getByRole('button', { name: 'Read gate brief' }));
    expect(speak).toHaveBeenCalledTimes(1);
    expect(speak.mock.calls[0][0].text).toContain('South Visitor Guardhouse');
    expect(speak.mock.calls[0][0].text).toContain('1 2 3 4');

    cleanup();
    delete window.speechSynthesis;
    delete window.SpeechSynthesisUtterance;
    render(<GateNavigationPanel service={GATED_SERVICE} />);
    expect(screen.queryByRole('button', { name: 'Read gate brief' })).toBeNull();
  });

  it('preserves legacy gateWaypoint when gateGuidance has no entryGate and retains gateId on verified_here without GPS', async () => {
    mockAdminFetch.mockResolvedValueOnce({ ok: true, status: 201, json: async () => ({ id: 'obs-2', status: 'verified' }) });
    const legacySvc = {
      id: 'visit-2',
      address: '200 Synthetic Way, Bradenton, FL',
      gateWaypoint: { lat: 27.44, lng: -82.42 },
      gateGuidance: { neighborhoodId: 'nb-2', entryGate: null, exitGate: null, hasRestrictedExit: true, insideTrack: [] },
    };
    render(<GateNavigationPanel service={legacySvc} />);
    expect(screen.getByRole('link', { name: 'Drive to house' }))
      .toHaveAttribute('href', 'https://www.google.com/maps/dir/?api=1&destination=200%20Synthetic%20Way%2C%20Bradenton%2C%20FL&waypoints=27.44%2C-82.42&travelmode=driving');

    fireEvent.click(screen.getByRole('button', { name: 'Report gate issue' }));
    fireEvent.change(screen.getByLabelText('Gate issue type'), { target: { value: 'verified_here' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send report' }));
    expect(await screen.findByText(/first to pin this open gate/i)).toBeInTheDocument();
    expect(mockAdminFetch).not.toHaveBeenCalled();

    cleanup();
    render(<GateNavigationPanel service={GATED_SERVICE} />);
    fireEvent.click(screen.getByRole('button', { name: 'Report gate issue' }));
    fireEvent.change(screen.getByLabelText('Gate issue type'), { target: { value: 'verified_here' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send report' }));
    await waitFor(() => {
      expect(mockAdminFetch).toHaveBeenCalledWith(
        '/admin/community-gates/visits/visit-1/report',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ outcome: 'verified_here', direction: 'report', gateId: 'g-entry' }),
        }),
      );
    });
  });

  it('with the host Map button (mapShown), drops the links Map duplicates and the report link', () => {
    render(<GateNavigationPanel service={GATED_SERVICE} mapShown />);
    expect(screen.getByText(/South Visitor Guardhouse/)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Drive to Visitor Gate/i })).toBeNull();
    expect(screen.getByRole('link', { name: 'Direct to house' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Report gate issue' })).toBeNull();
  });

  it('with mapShown, renders nothing when Map already covers the stop', () => {
    const plainGated = {
      id: 'visit-3', address: '8000 Synthetic Circle, Palmetto, FL',
      gateGuidance: { neighborhoodId: 'nb-3', entryGate: null, exitGate: null, hasRestrictedExit: false, insideTrack: [] },
    };
    const { container } = render(<GateNavigationPanel service={plainGated} mapShown />);
    expect(container.firstChild).toBeNull();
  });

  it('downsamples >500 recorded GPS points and resets recording when visit changes', async () => {
    let watchCb = null;
    const clearWatch = vi.fn();
    Object.defineProperty(navigator, 'geolocation', {
      configurable: true,
      value: {
        watchPosition: vi.fn((cb) => { watchCb = cb; return 42; }),
        clearWatch,
      },
    });
    mockAdminFetch
      .mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({ error: 'Offline' }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ pointCount: 40 }) });

    const noTrackSvc = { ...GATED_SERVICE, gateGuidance: { ...GATED_SERVICE.gateGuidance, insideTrack: [] } };
    const { rerender } = render(<GateNavigationPanel service={noTrackSvc} />);
    fireEvent.click(screen.getByRole('button', { name: 'Record inside path' }));
    for (let i = 0; i < 520; i += 1) watchCb({ coords: { latitude: 27.45 + i * 0.00001, longitude: -82.41 } });
    fireEvent.click(screen.getByRole('button', { name: /Save inside path/i }));
    expect(await screen.findByText('Offline')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Retry save path \(520 pts\)/i }));
    await waitFor(() => {
      const calls = mockAdminFetch.mock.calls.filter(([p]) => p.endsWith('/track'));
      expect(calls.length).toBe(2);
      expect(JSON.parse(calls[1][1].body).points.length).toBeLessThanOrEqual(450);
    });

    fireEvent.click(screen.getByRole('button', { name: 'Record inside path' }));
    watchCb({ coords: { latitude: 27.45, longitude: -82.41 } });
    rerender(<GateNavigationPanel service={{ ...noTrackSvc, id: 'visit-99' }} />);
    expect(clearWatch).toHaveBeenCalledWith(42);
    expect(screen.getByRole('button', { name: 'Record inside path' })).toBeInTheDocument();
  });
});
