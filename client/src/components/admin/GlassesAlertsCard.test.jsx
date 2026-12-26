// @vitest-environment jsdom
// The switches of the Waves Vision alerts: only in an app that has them, and showing what the iPhone saved.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import GlassesAlertsCard from './GlassesAlertsCard';

const START = { battery: true, heat: true, charge: true, lastStop: true, update: true, leftBehind: false };

// The app's side of the bridge (NativeBridge.swift). `takes` false: it does not save.
function app({ capabilities = ['glasses', 'glassesAlerts'], takes = true } = {}) {
  const alerts = { ...START };
  const asked = [];
  window.webkit = { messageHandlers: { wavesAdmin: { postMessage: (msg) => {
    asked.push(msg);
    const answer = (name, detail) => queueMicrotask(() => window.dispatchEvent(new CustomEvent(name, { detail: { requestId: msg.requestId, ...detail } })));
    if (msg.type === 'capabilities') return answer('wavesadmin:capabilities', { capabilities });
    if (msg.type !== 'glassesAlerts') return answer('wavesadmin:glasses', { status: 'ok' });
    if (msg.alert && !takes) return answer('wavesadmin:glasses', { status: 'failed' });
    if (msg.alert) alerts[msg.alert] = msg.on;
    return answer('wavesadmin:glasses', { status: 'ok', alerts: { ...alerts } });
  } } } };
  return asked;
}
afterEach(() => { cleanup(); vi.clearAllMocks(); delete window.webkit; });

it('turns one alert off and leaves the others', async () => {
  const asked = app();
  render(<GlassesAlertsCard />);
  fireEvent.click(await screen.findByRole('switch', { name: 'Low battery' }));
  await waitFor(() => expect(screen.getByRole('switch', { name: 'Low battery' })).not.toBeChecked());
  expect(asked.at(-1)).toMatchObject({ type: 'glassesAlerts', alert: 'battery', on: false });
  expect(screen.getByRole('switch', { name: 'Too hot' })).toBeChecked();
  expect(screen.getByRole('switch', { name: 'Left behind' })).not.toBeChecked();
});

it('says so when the iPhone did not save it, and keeps showing what is saved', async () => {
  app({ takes: false });
  render(<GlassesAlertsCard />);
  fireEvent.click(await screen.findByRole('switch', { name: 'Too hot' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('That was not saved. Try again.');
  expect(screen.getByRole('switch', { name: 'Too hot' })).toBeChecked();
});

it('stays away in an app without the switches', async () => {
  const asked = app({ capabilities: ['glasses', 'glassesCommands'] });
  const { container } = render(<GlassesAlertsCard />);
  await waitFor(() => expect(asked.map((msg) => msg.type)).toContain('capabilities'));
  await new Promise((done) => setTimeout(done, 20));
  expect(container).toBeEmptyDOMElement();
  expect(asked.map((msg) => msg.type)).not.toContain('glassesAlerts');
});
