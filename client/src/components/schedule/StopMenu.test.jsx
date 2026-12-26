// @vitest-environment jsdom
// More holds the field tools of the signed-in person's own stop (owner 2026-12-24).
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const setup = vi.hoisted(() => ({ reads: 0, value: { services: [{ key: 'pest' }] } }));
vi.mock('../tech/useTechEstimates', async () => {
  const { useEffect } = await import('react');
  return { default: () => { useEffect(() => { setup.reads += 1; }, []); return setup.value; } };
});
vi.mock('../tech/TechServicePhotosModal', () => ({ default: ({ serviceId }) => <div role="dialog" aria-label={`Photos ${serviceId}`} /> }));
vi.mock('../tech/TechTreatmentZoneModal', () => ({ default: (props) => <div role="dialog" aria-label={`Zone ${props.serviceId} ${props.lawnMode} ${props.expectedPropertyId}`} /> }));
vi.mock('../tech/FieldLeadModal', () => ({ default: ({ service, initialProspect, onClose }) => <div role="dialog" aria-label={`Flag ${service.id} ${initialProspect?.phone || ''}`.trim()}><button type="button" onClick={onClose}>Done</button></div> }));
vi.mock('../tech/TechEstimateSheet', () => ({ default: ({ service, onHandOff }) => <button type="button" onClick={() => onHandOff({ service, prospect: { phone: '555' } })}>Hand off</button> }));
vi.mock('../../hooks/useLinkLibrary', () => ({ default: () => ({}) }));
const adminFetch = vi.hoisted(() => vi.fn());
vi.mock('../../utils/admin-fetch', () => ({ adminFetch }));
import StopMenu from './StopMenu';

const VISIT = { id: 'v1', customerId: 'c1', customerName: 'Dana Sample', status: 'confirmed', technicianId: 't1', propertyId: 'h1', serviceType: 'Lawn care' };
const TOOLS = ['Photos', 'Photo check', 'Zone', 'Fertilizer', 'Flag', 'Estimate'];
const menu = (visit, more = {}) => (
  <MemoryRouter><StopMenu staffId="t1" service={visit} onClose={vi.fn()} dayActions={visit && { visit, technicians: [], onRefresh: vi.fn() }} {...more} /></MemoryRouter>
);
const shown = () => TOOLS.filter((name) => screen.queryByRole('button', { name, exact: true }));
const tap = (name) => fireEvent.click(screen.getByRole('button', { name, exact: true }));

beforeEach(() => { setup.reads = 0; setup.value = { services: [{ key: 'pest' }] }; });
afterEach(cleanup);

it.each([
  ['an own stop', VISIT, TOOLS],
  ['an own stop on site', { ...VISIT, status: 'on_site' }, TOOLS],
  ['a visit with nothing to trace', { ...VISIT, traceEligible: false }, ['Photos', 'Photo check', 'Fertilizer', 'Flag', 'Estimate']],
  ['a tree visit', { ...VISIT, serviceType: 'Tree & Shrub Care' }, ['Photos', 'Zone', 'Fertilizer', 'Flag', 'Estimate']],
  ['a pest visit', { ...VISIT, serviceType: 'Pest Control' }, ['Photos', 'Zone', 'Flag', 'Estimate']],
  ['a finished lawn visit', { ...VISIT, status: 'completed' }, ['Photos', 'Zone', 'Fertilizer', 'Flag', 'Estimate']],
  ['a skipped visit', { ...VISIT, status: 'skipped' }, ['Photos', 'Zone', 'Flag']],
  ["someone else's stop", { ...VISIT, technicianId: 't2' }, []],
])('offers the tools of %s', (_, visit, tools) => {
  render(menu(visit));
  expect(shown()).toEqual(tools);
});

it('has no Estimate while the tool is off, and reads its setup once, only for an own stop', () => {
  setup.value = null;
  const { rerender } = render(menu(null));
  rerender(menu({ ...VISIT, technicianId: 't2' }));
  expect(setup.reads).toBe(0);
  rerender(menu(VISIT));
  expect(shown()).toEqual(TOOLS.slice(0, -1));
  rerender(menu(null));
  rerender(menu(VISIT));
  expect(setup.reads).toBe(1);
});

it('keeps an open menu when the saved copy gives way to the day', () => {
  const { rerender } = render(menu(VISIT, { dayActions: null }));
  const open = screen.getByRole('dialog');
  expect(shown()).toEqual([]);
  rerender(menu(VISIT));
  expect(screen.getByRole('dialog')).toBe(open);
  expect(shown()).toEqual(TOOLS);
});

it.each([['Photos', 'Photos v1'], ['Zone', 'Zone v1 true h1'], ['Flag', 'Flag v1']])('opens %s for the stop, and it stays when the menu closes', async (name, dialog) => {
  const onClose = vi.fn();
  const { rerender } = render(menu(VISIT, { onClose }));
  tap(name);
  expect(onClose).toHaveBeenCalled();
  rerender(menu(null));
  expect(await screen.findByRole('dialog', { name: dialog })).toBeInTheDocument();
});

it('hands an estimate only the office can price on as a flag, with what was typed', async () => {
  const { rerender } = render(menu(VISIT));
  tap('Estimate');
  rerender(menu(null));
  fireEvent.click(await screen.findByRole('button', { name: 'Hand off' }));
  expect(await screen.findByRole('dialog', { name: 'Flag v1 555' })).toBeInTheDocument();
  tap('Done');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

const openTool = (name) => {
  const { rerender } = render(menu(VISIT));
  tap(name);
  rerender(menu(null));
};

it('opens the photo check ready for photos, and shows a check already done instead', async () => {
  adminFetch.mockResolvedValue({ facts: {} });
  openTool('Photo check');
  expect(await screen.findByRole('button', { name: 'Front' })).toBeEnabled();
  cleanup();
  adminFetch.mockResolvedValue({ facts: { lawnPreSprayBrief: { photoBrief: { assessmentId: 'a1', status: 'complete', summary: 'Dry spots by the drive.' } } } });
  openTool('Photo check');
  expect(await screen.findByText('Dry spots by the drive.')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Front' })).toBeNull();
  expect(adminFetch).toHaveBeenLastCalledWith('/admin/schedule/v1/visit-brief?peek=1');
});

it("opens the fertilizer map of the stop's property", async () => {
  adminFetch.mockResolvedValue({ map: null, version: 0 });
  openTool('Fertilizer');
  expect(await screen.findByRole('button', { name: /Row 1, column 1/ })).toBeEnabled();
  expect(adminFetch).toHaveBeenCalledWith('/admin/schedule/v1/property-areas/fertilizer-map');
});
