// @vitest-environment jsdom
import React from 'react';
import { describe, test, expect, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import GlassesStatusPill from './GlassesStatusPill';

describe('GlassesStatusPill', () => {
  afterEach(() => {
    cleanup();
    delete window.webkit;
  });

  test('renders nothing on desktop web when native glasses bridge is absent', () => {
    const { container } = render(<GlassesStatusPill />);
    expect(container.firstChild).toBeNull();
  });

  test('hides capture buttons when mounted globally without persistence handler, and gates truck-case on native support', () => {
    render(
      <GlassesStatusPill
        forceVisible
        initialStatus={{ connected: true, deviceName: 'Oakley Meta HSTN', batteryPercent: 85, thermalStatus: 'normal' }}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Waves Vision glasses controls/i }));
    expect(screen.queryByRole('button', { name: /Damage Shield/i })).toBeNull();
    expect(screen.queryByRole('switch', { name: 'In truck case' })).toBeNull();
    expect(screen.queryByText('Press once')).toBeNull();
    expect(screen.getByText('Oakley Meta HSTN · 85% battery')).toBeTruthy();
  });

  test('shows a press of the button only when the installed app answers it', () => {
    const { rerender } = render(<GlassesStatusPill key="new" forceVisible initialStatus={{ connected: true, voiceName: 'Apple Ava', noteMicrophone: 'granted' }} />);
    fireEvent.click(screen.getByRole('button', { name: /Waves Vision glasses controls/i }));
    expect(screen.getByText('Press twice').nextSibling.textContent).toBe('Repeat last alert');
    expect(screen.getByText('Hold').nextSibling.textContent).toBe('Let go, wait for “Go ahead”, then say “Note” and the note');
    expect(screen.queryByText(/Apple Ava/)).toBeNull();
    rerender(<GlassesStatusPill key="old" forceVisible initialStatus={{ connected: true }} />);
    fireEvent.click(screen.getByRole('button', { name: /Waves Vision glasses controls/i }));
    expect(screen.queryByText('Press twice')).toBeNull();
    expect(screen.queryByText('Hold')).toBeNull();
  });

  test('says heat only when the glasses are hot, and closes on its X', () => {
    const open = () => fireEvent.click(screen.getByRole('button', { name: /Waves Vision glasses controls/i }));
    const { rerender } = render(<GlassesStatusPill key="hot" forceVisible initialStatus={{ connected: true, batteryPercent: 85, thermalStatus: 'severe' }} />);
    open();
    expect(screen.getByText(/Too hot/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog', { name: 'Waves Vision controls' })).toBeNull();
    rerender(<GlassesStatusPill key="ok" forceVisible initialStatus={{ connected: true, batteryPercent: 85, thermalStatus: 'light' }} />);
    open();
    expect(screen.queryByText(/hot|light/i)).toBeNull();
  });

  test('names no device twice when nothing is paired', () => {
    render(<GlassesStatusPill forceVisible initialStatus={{ connected: false, deviceName: 'No glasses paired' }} />);
    fireEvent.click(screen.getByRole('button', { name: /Waves Vision glasses controls/i }));
    expect(screen.getByText('Not connected')).toBeTruthy();
    expect(screen.queryByText(/No glasses paired/)).toBeNull();
  });

  test('Reconnect with paired glasses says so and is no error', async () => {
    const postMessage = (msg) => window.dispatchEvent(new CustomEvent('wavesadmin:glasses', {
      detail: { requestId: msg.requestId, status: 'ok', action: msg.type, message: 'The glasses are paired and connected.' },
    }));
    window.webkit = { messageHandlers: { wavesAdmin: { postMessage } } };
    render(<GlassesStatusPill forceVisible initialStatus={{ connected: true }} />);
    fireEvent.click(screen.getByRole('button', { name: /Waves Vision glasses controls/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    expect(await screen.findByText('The glasses are paired and connected.')).toBeTruthy();
  });

  test('flips 720p POV Clip to Stop Clip on start, and toggles truck-case when supported', async () => {
    const posted = [];
    const onCaptureReady = vi.fn().mockResolvedValue(undefined);
    window.webkit = {
      messageHandlers: {
        wavesAdmin: {
          postMessage: (msg) => {
            posted.push(msg);
            const detail = { requestId: msg.requestId, status: 'ok' };
            if (msg.type === 'glassesSetInCase') detail.inTruckCase = msg.inCase;
            else if (msg.type === 'glassesStartClip') detail.action = 'clipStarted';
            else if (msg.type === 'glassesStatus') Object.assign(detail, { connected: true, batteryPercent: 18, recordingClip: true, inTruckCase: false });
            else if (msg.type === 'glassesCapturePhoto') Object.assign(detail, { contentType: 'image/jpeg', dataBase64: 'AAAA' });
            window.dispatchEvent(new CustomEvent('wavesadmin:glasses', { detail }));
          },
        },
      },
    };
    render(
      <GlassesStatusPill
        forceVisible
        activeStopId="stop-42"
        onCaptureReady={onCaptureReady}
        initialStatus={{
          connected: true,
          deviceName: 'Oakley Meta HSTN',
          batteryPercent: 18,
          chargingState: 'notCharging',
          thermalStatus: 'moderate',
          inTruckCase: false,
          lastSeenPin: { latitude: 27.4989, longitude: -82.5748, stopLabel: '412 Oak St', batteryPercent: 18 },
        }}
      />,
    );

    const trigger = screen.getByRole('button', { name: /Waves Vision glasses controls/i });
    expect(trigger.textContent).toContain('18%');
    expect(screen.getByLabelText(/Glasses health warning/i)).toBeTruthy();

    fireEvent.click(trigger);
    expect(screen.getByText(/412 Oak St/i)).toBeTruthy();
    expect(screen.getByRole('link', { name: /Map/i }).getAttribute('href')).toContain('maps.apple.com');

    fireEvent.click(screen.getByRole('button', { name: /720p POV Clip/i }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Stop Clip/i })).toBeTruthy());

    expect(screen.getByRole('group', { name: 'Glasses actions' }).querySelector('button').textContent).toContain('Stop Clip');
    fireEvent.click(screen.getByRole('switch', { name: 'In truck case', checked: false }));
    expect(posted.some((m) => m.type === 'glassesSetInCase' && m.inCase === true)).toBe(true);
  });

  test('stays open on the stray off-screen press iOS sends before a mouse click, and closes on a real outside press', () => {
    render(<GlassesStatusPill forceVisible initialStatus={{ connected: false }} />);
    fireEvent.click(screen.getByRole('button', { name: /Waves Vision glasses controls/i }));
    fireEvent.mouseDown(document.documentElement, { clientX: -1, clientY: -1 });
    expect(screen.getByRole('dialog', { name: 'Waves Vision controls' })).toBeTruthy();
    fireEvent.mouseDown(document.body, { clientX: 5, clientY: 400 });
    expect(screen.queryByRole('dialog', { name: 'Waves Vision controls' })).toBeNull();
  });
});
