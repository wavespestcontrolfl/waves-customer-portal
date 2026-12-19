// @vitest-environment jsdom
import React from 'react';
import { describe, test, expect, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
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

  test('shows live battery, last-seen pin, offline queue badge, and truck-case toggle', () => {
    const posted = [];
    window.webkit = {
      messageHandlers: {
        wavesAdmin: {
          postMessage: (msg) => {
            posted.push(msg);
            window.dispatchEvent(new CustomEvent('wavesadmin:glasses', {
              detail: { requestId: msg.requestId, status: 'ok', inTruckCase: true },
            }));
          },
        },
      },
    };
    render(
      <GlassesStatusPill
        forceVisible
        initialStatus={{
          connected: true,
          deviceName: 'Oakley Meta HSTN',
          batteryPercent: 18,
          chargingState: 'notCharging',
          thermalStatus: 'moderate',
          offlineQueuePending: 2,
          inTruckCase: false,
          lastSeenPin: { latitude: 27.4989, longitude: -82.5748, stopLabel: '412 Oak St', batteryPercent: 18 },
        }}
      />,
    );

    const trigger = screen.getByRole('button', { name: /Waves Vision glasses controls/i });
    expect(trigger.textContent).toContain('18%');
    expect(screen.getByLabelText(/Glasses health warning/i)).toBeTruthy();

    fireEvent.click(trigger);
    expect(screen.getByRole('dialog', { name: /Waves Vision controls/i })).toBeTruthy();
    expect(screen.getByText(/Oakley Meta HSTN/i)).toBeTruthy();
    expect(screen.getByText(/412 Oak St/i)).toBeTruthy();
    expect(screen.getByRole('link', { name: /Map/i }).getAttribute('href')).toContain('maps.apple.com');

    fireEvent.click(screen.getByRole('button', { name: /Mark In Truck Case/i }));
    expect(posted.some((m) => m.type === 'glassesSetInCase' && m.inCase === true)).toBe(true);
  });
});
