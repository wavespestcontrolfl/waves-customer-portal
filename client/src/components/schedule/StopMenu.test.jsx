// @vitest-environment jsdom
// More holds the field tools of the signed-in person's own stop (owner 2026-12-24).
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
const flags = vi.hoisted(() => new Set());
vi.mock('../../hooks/useFeatureFlag', async (original) => ({ ...(await original()), useFeatureFlag: (name) => flags.has(name) }));
vi.mock('../protocols/VisitSop', () => ({ VisitSopSheet: ({ visit }) => <div role="dialog" aria-label={`SOP ${visit.id}`} /> }));
vi.mock('../tech/VisualNotesPanel', () => ({ default: ({ service, onBusyChange }) => <><p>Notes for {service.id}</p><button type="button" onClick={() => onBusyChange(true)}>Save</button></> }));
vi.mock('../../pages/tech/TechRecapCapture', () => ({ default: ({ service, staffId, recoveryStore }) => <p>Clips for {service.id} by {staffId}, {recoveryStore.failedDrafts.size} failed</p> }));
const adminFetch = vi.hoisted(() => vi.fn());
vi.mock('../../utils/admin-fetch', () => ({ adminFetch }));
import StopMenu from './StopMenu';

const VISIT = { id: 'v1', customerId: 'c1', customerName: 'Dana Sample', status: 'confirmed', technicianId: 't1', propertyId: 'h1', serviceType: 'Lawn care' };
const TOOLS = ['Photos', 'Photo check', 'Zone', 'Fertilizer', 'Flag', 'Estimate', 'SOP'];
const ON_SITE_TOOLS = ['Visual notes', 'Clips', 'Treat today'];
const menu = (visit, more = {}) => (
  <MemoryRouter><StopMenu staffId="t1" service={visit} onClose={vi.fn()} dayActions={visit && { visit, technicians: [], onRefresh: vi.fn() }} {...more} /></MemoryRouter>
);
const shown = () => [...TOOLS, ...ON_SITE_TOOLS].filter((name) => screen.queryByRole('button', { name, exact: true }));
const tap = (name) => fireEvent.click(screen.getByRole('button', { name, exact: true }));

beforeEach(() => { flags.clear(); setup.reads = 0; setup.value = { services: [{ key: 'pest' }] }; });
afterEach(cleanup);

it.each([
  ['an own stop', VISIT, TOOLS],
  ['an own stop on site', { ...VISIT, status: 'on_site' }, TOOLS],
  ['a visit with nothing to trace', { ...VISIT, traceEligible: false }, ['Photos', 'Photo check', 'Fertilizer', 'Flag', 'Estimate', 'SOP']],
  ['a tree visit', { ...VISIT, serviceType: 'Tree & Shrub Care' }, ['Photos', 'Zone', 'Fertilizer', 'Flag', 'Estimate', 'SOP']],
  ['a pest visit', { ...VISIT, serviceType: 'Pest Control' }, ['Photos', 'Zone', 'Flag', 'Estimate', 'SOP']],
  ['a finished lawn visit', { ...VISIT, status: 'completed' }, ['Photos', 'Zone', 'Fertilizer', 'Flag', 'Estimate', 'SOP']],
  ['a skipped visit', { ...VISIT, status: 'skipped' }, ['Photos', 'Zone', 'Flag', 'SOP']],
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
  expect(shown()).toEqual(TOOLS.filter((name) => name !== 'Estimate'));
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

it.each([['Photos', 'Photos v1'], ['Zone', 'Zone v1 true h1'], ['Flag', 'Flag v1'], ['SOP', 'SOP v1']])('opens %s for the stop, and it stays when the menu closes', async (name, dialog) => {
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

const AT_HOME = { ...VISIT, status: 'on_site', serviceType: 'Pest Control', completionProfile: { category: 'pest_control' }, onsiteTreatTodayOffer: { estimateId: 'e1', active: false } };

it.each([
  ['at the home', AT_HOME, ON_SITE_TOOLS],
  ['at a lawn home', { ...AT_HOME, serviceType: 'Lawn care', completionProfile: { category: 'lawn_care' } }, ['Visual notes', 'Treat today']],
  ['with no estimate to offer', { ...AT_HOME, onsiteTreatTodayOffer: null }, ['Visual notes', 'Clips']],
  ['on the way', { ...AT_HOME, status: 'en_route' }, []],
  ['finished', { ...AT_HOME, status: 'completed' }, []],
])('has the on-site tools only while on site: %s', (_, visit, tools) => {
  flags.add('visual_service_notes_enabled').add('pest-recap-v1');
  render(menu(visit));
  expect(shown().filter((name) => ON_SITE_TOOLS.includes(name))).toEqual(tools);
});

it('has no visual notes or clips while they are off', () => {
  render(menu(AT_HOME));
  expect(shown().filter((name) => ON_SITE_TOOLS.includes(name))).toEqual(['Treat today']);
});

it('keeps visual notes open while one saves', async () => {
  flags.add('visual_service_notes_enabled');
  render(menu(AT_HOME));
  tap('Visual notes');
  const sheet = await screen.findByRole('dialog', { name: 'Visual notes' });
  expect(sheet).toHaveTextContent('Notes for v1');
  tap('Save');
  expect(within(sheet).getByRole('button', { name: 'Close' })).toBeDisabled();
});

it('takes recap clips as the signed-in person', async () => {
  flags.add('pest-recap-v1');
  render(menu(AT_HOME));
  tap('Clips');
  expect(await screen.findByRole('dialog', { name: 'Clips' })).toHaveTextContent('Clips for v1 by t1, 0 failed');
});

it('offers treatment today, and says when that did not save', async () => {
  adminFetch.mockResolvedValueOnce({ active: true }).mockRejectedValueOnce(new Error('The estimate was accepted.'));
  const onRefresh = vi.fn();
  const { rerender } = render(menu(AT_HOME, { dayActions: { visit: AT_HOME, technicians: [], onRefresh } }));
  tap('Treat today');
  // The menu closes under the screen, and the day's actions go with it.
  rerender(menu(null));
  const offer = await screen.findByRole('switch', { name: 'Offer treatment today' });
  expect(offer).not.toBeChecked();
  fireEvent.click(offer);
  await waitFor(() => expect(offer).toBeChecked());
  expect(onRefresh).toHaveBeenCalledTimes(1);
  expect(adminFetch).toHaveBeenLastCalledWith('/admin/schedule/v1/onsite-treat-today', { method: 'POST', body: JSON.stringify({ estimateId: 'e1', enabled: true }) });
  fireEvent.click(offer);
  expect(await screen.findByText('The estimate was accepted.')).toBeInTheDocument();
  expect(offer).toBeChecked();
});

const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });

it.each([
  ['a technician, today', {}, false, true],
  ['the office, which marks it itself', {}, true, false],
  ['another day', { scheduledDate: '2020-01-02' }, false, false],
  ['a finished visit', { status: 'completed' }, false, false],
])('offers No-show to the right person: %s', (_, visit, office, shows) => {
  render(menu({ ...VISIT, scheduledDate: today(), ...visit }, { office }));
  expect(Boolean(screen.queryByRole('button', { name: 'No-show' }))).toBe(shows);
});

it.each([
  ['a technician, done or not', { status: 'completed' }, { canBook: true }, true],
  ['nobody while the switch is off', {}, {}, false],
  ['the office, which has its own form', {}, { canBook: true, office: true }, false],
  ['a cancelled stop', { status: 'cancelled' }, { canBook: true }, false],
])('offers Book to the right person: %s', (_, visit, props, shows) => {
  render(menu({ ...VISIT, customerId: 'c1', ...visit }, props));
  expect(Boolean(screen.queryByRole('button', { name: 'Book' }))).toBe(shows);
});

it.each([
  ['a technician on a plan visit', { isRecurring: true }, { canChangePlan: true }, true],
  ['nobody on a one-time visit', {}, { canChangePlan: true }, false],
  ['nobody while the switch is off', { isRecurring: true }, {}, false],
  ['the office, which has its own form', { isRecurring: true }, { canChangePlan: true, office: true }, false],
])('offers Plan to the right person: %s', (_, visit, props, shows) => {
  render(menu({ ...VISIT, ...visit }, props));
  expect(Boolean(screen.queryByRole('button', { name: 'Plan' }))).toBe(shows);
});

it('tells the office about a no-show only when the button is tapped, and says when it did not arrive', async () => {
  adminFetch.mockReset();
  adminFetch.mockRejectedValueOnce(new Error('No signal')).mockResolvedValueOnce({ success: true });
  const visit = { ...VISIT, scheduledDate: today() };
  const { rerender } = render(menu(visit));
  tap('No-show');
  rerender(menu(null));
  fireEvent.click(await screen.findByRole('button', { name: 'Tell the office' }));
  expect(await screen.findByText('No signal')).toBeInTheDocument();
  tap('Tell the office');
  expect(await screen.findByText(/The office knows/)).toBeInTheDocument();
  expect(adminFetch.mock.calls).toEqual(Array(2).fill(['/admin/schedule/v1/no-show-report', { method: 'POST' }]));
});
