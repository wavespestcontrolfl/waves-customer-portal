// @vitest-environment jsdom
// Closeouts this phone could not send, and "Close stop" spoken, on Schedule (owner 2026-12-25).
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import DispatchPageV2 from './DispatchPageV2';
import { adminFetch } from '../../utils/admin-fetch';
import { askToCloseStop } from '../../components/tech/wavesVoiceCommands';
import { etDateString } from '../../lib/timezone';

vi.mock('../../utils/admin-fetch', () => ({ adminFetch: vi.fn(), isRateLimitError: () => false }));
vi.mock('./SchedulePage', () => ({
  CompletionPanel: ({ service }) => <div>Long form for {service.id}</div>, RescheduleModal: () => null, EditServiceModal: () => null, ProtocolPanel: () => null, completionResumeOwed: () => false,
}));
const sheet = vi.hoisted(() => (name) => ({ default: ({ service, onViewDetails, onFullForm }) => <div>{name} for {service.id}, report {String(Boolean(service.reportFlow))}, details {String(Boolean(onViewDetails))}, retry only {String(service.recoveryOnly)}<button type="button" onClick={onFullForm}>Full form</button></div> }));
vi.mock('../../components/tech/FastCompleteSheet', () => sheet('Pest'));
vi.mock('../../components/tech/FastCompleteLawnSheet', () => sheet('Lawn'));
vi.mock('../../components/tech/FastCompleteTreeShrubSheet', () => sheet('Tree'));
vi.mock('../../components/tech/FastCompleteLawnReserviceSheet', () => sheet('Lawn re-service'));
vi.mock('../../components/tech/FastCompleteMosquitoSheet', () => sheet('Mosquito'));
vi.mock('../../components/tech/FastCompleteTermiteTreatmentSheet', () => sheet('Termite'));
vi.mock('../../components/tech/FastCompleteAssessmentSheet', () => sheet('Assessment'));
vi.mock('../../components/schedule/MobileDispatchList', () => ({ default: () => null }));
vi.mock('../../components/schedule/MobileDayStrip', () => ({ default: () => null }));
vi.mock('../../hooks/useFeatureFlag', () => ({ useFeatureFlag: () => false, useFeatureFlagReady: () => ({ enabled: false, ready: true, known: true }) }));
const saved = vi.hoisted(() => ({ attempts: new Map(), kind: null }));
vi.mock('../../hooks/useSavedFastCompletions', async (original) => ({ ...(await original()), default: () => ({ attempts: saved.attempts, readNotice: '', rescanIfUnread() {}, resolveTap: async () => ({ kind: saved.kind }) }) }));

const today = etDateString();
const here = { id: 'v1', customerName: 'Dana Sample', technicianId: 't1', address: '100 Example Lane', serviceType: 'Pest Control', status: 'on_site', scheduledDate: today,
  completionProfile: { category: 'pest_control', serviceKey: 'pest_control_quarterly', findingsType: null }, fastCompleteReportEnabled: true, propertyId: null };
const mount = ({ role = 'technician', entry = '/admin/dispatch' } = {}) => {
  adminFetch.mockImplementation(async () => ({ date: today, services: [here], technicians: [], techSummary: [], products: [], types: [] }));
  render(<MemoryRouter initialEntries={[entry]}><Routes><Route element={<Outlet context={{ user: { id: 't1', role } }} />}><Route path="*" element={<DispatchPageV2 />} /></Route></Routes></MemoryRouter>);
};
beforeEach(() => {
  saved.attempts = new Map();
  vi.stubGlobal('innerWidth', 390);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ alerts: [] }) })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it.each([
  ['report', 'Pest'], ['pest', 'Pest'], ['lawn_visit', 'Lawn'], ['lawn_reservice', 'Lawn re-service'], ['tree_shrub', 'Tree'], ['mosquito', 'Mosquito'], ['termite_treatment', 'Termite'], ['assessment', 'Assessment'],
])('opens a closeout saved as %s in the %s sheet, though its visit is not on this day', async (kind, name) => {
  saved.attempts = new Map([['gone', { serviceId: 'gone', summary: 'Closeout', storedAt: 1 }]]);
  saved.kind = kind;
  mount();
  fireEvent.click(await screen.findByRole('button', { name: 'Open Closeout' }));
  expect(await screen.findByText(new RegExp(`^${name} for gone, report ${kind === 'report'}, details false`))).toBeInTheDocument();
  // Dropped here, an assessment has no customer or home to start over with.
  if (kind === 'assessment') expect(screen.getByText(/retry only true/)).toBeInTheDocument();
  // There is no visit here to fill a long form in for.
  fireEvent.click(screen.getByRole('button', { name: 'Full form' }));
  expect(screen.queryByText(/Long form/)).toBeNull();
  expect(await screen.findByRole('button', { name: 'Open Closeout' })).toBeInTheDocument();
});

it('opens the closeout an office link names over today, though its visit is on another day', async () => {
  saved.attempts = new Map([['gone', { serviceId: 'gone', summary: 'Closeout', storedAt: 1 }]]);
  saved.kind = 'report';
  mount({ role: 'admin', entry: `/admin/dispatch?tab=schedule&date=${today}&savedCloseout=gone` });
  expect(await screen.findByText(/^Pest for gone, report true/)).toBeInTheDocument();
  expect(screen.queryByText('Closeouts not sent')).toBeNull();
});

it('opens the closeout of the stop the person is at when they say "Close stop"', async () => {
  mount();
  await act(async () => { askToCloseStop(); });
  expect(await screen.findByText(/^Pest for v1/)).toBeInTheDocument();
});
