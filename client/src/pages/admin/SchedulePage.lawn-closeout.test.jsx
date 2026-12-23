// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { CompletionPanel } from './SchedulePage';
import { refetchFlags } from '../../hooks/useFeatureFlag';

const products = [{ id: 'test-k', name: 'Test liquid fertilizer', category: 'fertilizer', rate_unit: 'fl_oz', default_rate_per_1000: 99 }];
const secondProduct = { id: 'test-micro', name: 'Test micronutrients', category: 'fertilizer', rate_unit: 'fl_oz', default_rate_per_1000: 99 };
const service = { id: 'test-visit', customerId: 'test-property', serviceType: 'Every 6 Weeks Lawn Care Service', completionProfile: { serviceKey: 'lawn', requiresProducts: true }, scheduledDate: '2026-09-05', waveguardTier: 'Silver', status: 'on_site', price: 0 };
let submit;
let planResolvers;
let delayPlan;
let mixAmount;
let improvementsEnabled;
let history;
let lastVisit;
let defaultsEnabled;
let failPlan;
let withdrawDefaults;
let catalog;
let optionalOptions;
let planWarnings;
let delayFlags;
let flagResolvers;
let reentryDefaultsFromEvidence;
let completionActions;
let actionsGate;
let failActions;
let propertyAreas;
beforeEach(async () => {
  propertyAreas = null;
  reentryDefaultsFromEvidence = false;
  delayFlags = false;
  flagResolvers = [];
  completionActions = { actions: [] };
  actionsGate = null;
  failActions = false;
  history = [{ confirmed_by_tech: true, service_date: '2026-07-10', overall_score: 81 }];
  improvementsEnabled = true;
  lastVisit = undefined;
  defaultsEnabled = false;
  failPlan = false;
  withdrawDefaults = false;
  catalog = products;
  optionalOptions = [];
  planWarnings = [];
  localStorage.clear();
  localStorage.setItem('waves_admin_token', 'test-token');
  localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'technician' }));
  window.history.replaceState({}, '', '/?completionImprovements=1');
  delayPlan = false;
  mixAmount = 15;
  planResolvers = [];
  submit = vi.fn().mockRejectedValue(new Error('Synthetic submit'));
  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
    let data = {};
    if (url.includes('feature-flags')) {
      if (delayFlags) await new Promise((resolve) => { flagResolvers.push(resolve); });
      data = { flags: { 'lawn-completion-improvements': improvementsEnabled } };
    }
    if (url.includes('property-areas')) data = propertyAreas || { enabled: false };
    if (url.includes('turf-profile')) data = { profile: { lawn_sqft: 5000 } };
    if (url.includes('lawn-assessment/service')) data = { ...(lastVisit !== undefined ? { lastVisit } : {}), assessment: { id: 'assessment-current', confirmed_by_tech: true, turf_density: 82, weed_suppression: 85, color_health: 85, stress_damage: 80 } };
    if (url.includes('lawn-assessment/history')) data = { history };
    if (url.includes('treatment-plans')) {
      const body = options.body ? JSON.parse(options.body) : {};
      const sqft = Object.hasOwn(body, 'lawnSqft') ? body.lawnSqft : 5000;
      const visitId = /treatment-plans\/([^/?]+)/.exec(url)[1];
      if (delayPlan) await new Promise((resolve) => { planResolvers.push(resolve); });
      if (failPlan) throw new Error('Synthetic plan outage');
      data = { plan: { protocol: {}, mixCalculator: { items: [{ product: products[0], mix: { ratePer1000: 3, rateUnit: 'fl_oz', amount: mixAmount, amountUnit: 'fl_oz', treatedSqft: 5000 } }] } } };
      if (planWarnings.length) data.plan.propertyGate = { warnings: planWarnings };
      if (defaultsEnabled) {
        const items = (withdrawDefaults ? [] : catalog).map((product, index) => ({ product, selected: true, applicationMethod: 'broadcast_spray',
          mix: { ratePer1000: index === 0 ? 3 : 2, rateUnit: 'fl_oz', amount: sqft ? sqft * (index === 0 ? 3 : 2) / 1000 : null, amountUnit: 'fl_oz', treatedSqft: sqft } }));
        const baseline = { id: 'baseline', date: '2026-07-01', overall_score: 60 };
        const previous = { id: 'previous', date: '2026-08-01', overall_score: 81 };
        data.plan.mixCalculator.items = items;
        data.plan.completionDefaults = { enabled: true, serviceId: visitId, propertyId: 'property-a', lawnSqft: sqft,
          // Optional protocol rows reach the client as id/name only (server options), never as defaults.
          items, options: [...items, ...optionalOptions.map(({ applicationMethod, group, gateNotes, prefillAmount, ...product }) => ({ product: { id: product.id, name: product.name }, applicationMethod, ...(group ? { group } : {}), ...(gateNotes ? { gateNotes } : {}), ...(prefillAmount === false ? { prefillAmount } : {}) }))], propertyMatchesProfile: true,
          history: { available: true, rows: [baseline, previous], current: null, baseline, previous, progress: { baselineDelta: 21 } } };
      }
    }
    if (url.includes('tech-tips')) data = { available: true, groups: [{ id: 'lawn', label: 'Lawn care', tips: [{ id: 'lawn_water_morning', label: 'Water in the morning', copy: 'Use the morning irrigation window.' }] }] };
    if (url.includes('generate-report')) data = { report: 'WHAT WE DID:\nApplied the old products.\nWHAT WE FOUND:\nLawn looked fine.' };
    if (url.includes('completion-actions')) {
      if (actionsGate) await actionsGate;
      if (failActions) throw new Error('Synthetic protocol list outage');
      data = completionActions;
    }
    if (url.includes('property-map')) data = { available: false, stationsLoaded: true };
    if (reentryDefaultsFromEvidence && url.includes('reentry-defaults')) data = url.includes('applicationsRecorded=1')
      ? { exteriorMinutes: 30, interiorMinutes: 120 } : { exteriorMinutes: 0, interiorMinutes: 0 };
    return { ok: true, json: async () => data };
  }));
  await refetchFlags();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const mount = () => render(<CompletionPanel service={service} products={catalog} onClose={() => {}} onSubmit={submit} />);
const integrityService = {
  ...service,
  id: 'integrity-visit',
  // Not a regular pest visit (owner 2026-10-04: those take no Protocol actions
  // field), so the field these marker tests drive is still on the form.
  serviceType: 'Pest Control Service',
  completionProfile: { serviceKey: 'pest', billingType: 'recurring', requiresProducts: false },
  waveguardTier: null,
};
const mountIntegrity = () => render(<CompletionPanel service={integrityService} products={[]} onClose={() => {}} onSubmit={submit} />);

const integrityActionList = (action) => ({
  programKey: 'lawn',
  visit: { visit: 9, month: 'Sep' },
  actions: [{ id: 'integrity-action', note: action.label, raw: action.label, ...action }],
});

it.each([false, true])('clears and optionally re-adds an action after Generate: readd=%s', async (readd) => {
  const label = 'Inspected the recorded lawn service areas.';
  completionActions = integrityActionList({ label, scope: 'exterior', treatmentApplied: false });
  mountIntegrity();

  const select = await screen.findByLabelText('Add protocol action');
  await screen.findByRole('option', { name: label });
  fireEvent.change(select, { target: { value: 'integrity-action' } });
  expect(screen.getByPlaceholderText(/Notes about this service/).value).toContain(`[Protocol] ${label}`);
  fireEvent.click(screen.getAllByRole('button', { name: /generate ai/i })[0]);
  await waitFor(() => expect(screen.getByPlaceholderText(/Notes about this service/).value).toContain('WHAT WE DID'));
  fireEvent.click(await screen.findByRole('button', { name: `Remove protocol item: ${label}` }));
  if (readd) fireEvent.change(select, { target: { value: 'integrity-action' } });

  fireEvent.click(screen.getByRole('button', { name: /complete & send recap/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  const body = submit.mock.calls[0][1];
  expect(body.protocolActionsCompleted.includes(label)).toBe(readd);
  expect(body.technicianNotes.includes(label)).toBe(readd);
});

it.each(['Protocol', 'Protocol optional', 'Action'])('removes an edited generated-note [%s] marker with its detached action', async (tag) => {
  const label = 'Inspected the recorded lawn service areas.';
  completionActions = integrityActionList({ label, scope: 'exterior', treatmentApplied: false });
  mountIntegrity();

  const select = await screen.findByLabelText('Add protocol action');
  await screen.findByRole('option', { name: label });
  fireEvent.change(select, { target: { value: 'integrity-action' } });
  fireEvent.click(screen.getAllByRole('button', { name: /generate ai/i })[0]);
  const notes = screen.getByPlaceholderText(/Notes about this service/);
  await waitFor(() => expect(notes.value).toContain('WHAT WE DID'));
  fireEvent.change(notes, { target: { value: `Reviewed generated prose.\n[${tag}] ${label}` } });
  fireEvent.click(await screen.findByRole('button', { name: `Remove protocol item: ${label}` }));
  expect(notes.value).toBe('Reviewed generated prose.');

  fireEvent.click(screen.getByRole('button', { name: /complete & send recap/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0][1].protocolActionsCompleted).not.toContain(label);
  expect(submit.mock.calls[0][1].technicianNotes).not.toContain(label);
});

it('removes a detached marker with no space after the tag, matching the server grammar', async () => {
  const label = 'Inspected the recorded lawn service areas.';
  completionActions = integrityActionList({ label, scope: 'exterior', treatmentApplied: false });
  mountIntegrity();

  const select = await screen.findByLabelText('Add protocol action');
  await screen.findByRole('option', { name: label });
  fireEvent.change(select, { target: { value: 'integrity-action' } });
  fireEvent.click(screen.getAllByRole('button', { name: /generate ai/i })[0]);
  const notes = screen.getByPlaceholderText(/Notes about this service/);
  await waitFor(() => expect(notes.value).toContain('WHAT WE DID'));
  // taggedCompletionNoteLines (server, complete-scheduled-service.js) matches
  // /^\[([^\]]+)\]\s*(.+)$/ — the space after the closing bracket is
  // optional, so a technician-typed "[Protocol]Label" with no space still
  // reconstructs the action server-side. The client cleanup must delete it
  // too (codex P2 #5051, SchedulePage.jsx:15660).
  fireEvent.change(notes, { target: { value: `Reviewed generated prose.\n[Protocol]${label}` } });
  fireEvent.click(await screen.findByRole('button', { name: `Remove protocol item: ${label}` }));
  expect(notes.value).toBe('Reviewed generated prose.');

  fireEvent.click(screen.getByRole('button', { name: /complete & send recap/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0][1].protocolActionsCompleted).not.toContain(label);
  expect(submit.mock.calls[0][1].technicianNotes).not.toContain(label);
});

it('keeps a completed action through submit when its marker is edited to no-space', async () => {
  const label = 'Inspected the recorded lawn service areas.';
  completionActions = integrityActionList({ label, scope: 'exterior', treatmentApplied: false });
  mountIntegrity();

  const select = await screen.findByLabelText('Add protocol action');
  await screen.findByRole('option', { name: label });
  fireEvent.change(select, { target: { value: 'integrity-action' } });
  const notes = screen.getByPlaceholderText(/Notes about this service/);
  expect(notes.value).toContain(`[Protocol] ${label}`);
  // The server grammar makes the space after "]" optional, so the edited
  // line is still a live marker: the action and its scope must survive.
  fireEvent.change(notes, { target: { value: `[Protocol]${label}` } });

  fireEvent.click(screen.getByRole('button', { name: /complete & send recap/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  const body = submit.mock.calls[0][1];
  expect(body.protocolActionsCompleted).toContain(label);
  expect(body.protocolActionScopesCompleted).toContainEqual({ label, scope: 'exterior', treatmentApplied: false });
  expect(body.technicianNotes).toBe(`[Protocol]${label}`);
});

it('still prunes a no-space marker for a label the loaded list no longer offers', async () => {
  const retiredAction = 'Retired planned lawn application.';
  localStorage.setItem(`waves_completion_draft_${service.id}`, JSON.stringify({
    serviceId: service.id, savedAt: Date.now(),
    notes: `Handwritten visit note.\n[Protocol]${retiredAction}`,
    preGenerationNotes: `[Protocol]${retiredAction}`,
    selectedProducts: [{ productId: 'test-k', rate: 3, rateUnit: 'fl_oz', totalAmount: 15, amountUnit: 'fl_oz', areaValue: 5000, areaUnit: 'sqft' }],
    areasServiced: ['Front yard'], selectedProtocolActionLabels: [retiredAction],
    chipLinesDetached: false,
  }));
  mount();
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  await waitFor(() => expect(fetch.mock.calls.some(([url]) => url.includes('completion-actions'))).toBe(true));
  fireEvent.click(screen.getByRole('button', { name: /complete & send recap/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0][1].protocolActionsCompleted).not.toContain(retiredAction);
  expect(submit.mock.calls[0][1].technicianNotes).not.toContain(retiredAction);
});

it.each([
  ['spray application', {}, 1],
  ['no-dry-down application', { dryDown: false }, 0],
])('records scope and drying evidence for an existing protocol action: %s', async (_name, dryingEvidence, applicationsRecorded) => {
  reentryDefaultsFromEvidence = true;
  const label = `Completed ${_name}.`;
  completionActions = integrityActionList({
    label, scope: 'interior', treatmentApplied: true, ...dryingEvidence,
  });
  mountIntegrity();

  const select = await screen.findByLabelText('Add protocol action');
  await screen.findByRole('option', { name: label });
  fireEvent.change(select, { target: { value: 'integrity-action' } });
  await waitFor(() => expect(fetch.mock.calls.filter(([url]) => url.includes('reentry-defaults')).at(-1)[0])
    .toContain(`applicationsRecorded=${applicationsRecorded}`));
  fireEvent.click(screen.getByRole('button', { name: /complete & send recap/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0][1].protocolActionScopesCompleted).toContainEqual({
    label, scope: 'interior', treatmentApplied: true, ...dryingEvidence,
  });
});

it('withdraws spray evidence when a marker-backed application is no longer active', async () => {
  reentryDefaultsFromEvidence = true;
  const label = 'Completed the recorded liquid application.';
  completionActions = integrityActionList({ label, scope: 'exterior', treatmentApplied: true });
  mountIntegrity();

  const select = await screen.findByLabelText('Add protocol action');
  await screen.findByRole('option', { name: label });
  fireEvent.change(select, { target: { value: 'integrity-action' } });
  await waitFor(() => expect(fetch.mock.calls.filter(([url]) => url.includes('reentry-defaults')).at(-1)[0])
    .toContain('applicationsRecorded=1'));
  fireEvent.change(screen.getByPlaceholderText(/Notes about this service/), { target: { value: '' } });
  await waitFor(() => expect(fetch.mock.calls.filter(([url]) => url.includes('reentry-defaults')).at(-1)[0])
    .toContain('applicationsRecorded=0'));
});

it.each([
  [Array.from({ length: 20 }, (_, i) => `Recorded action ${i + 1}.`), 'at most 20 entries', '[Action] Another recorded action.'],
  [['Recorded action '.repeat(17)], 'keep each line under 240 characters'],
])('blocks completed actions the server would truncate: %s', async (actions, message, extraMarker = '') => {
  localStorage.setItem(`waves_completion_draft_${service.id}`, JSON.stringify({
    serviceId: service.id, savedAt: Date.now(), notes: `${actions.map((label) => `[Protocol] ${label}`).join('\n')}\n${extraMarker}`,
    selectedProducts: [{ productId: 'test-k', rate: 3, rateUnit: 'fl_oz', totalAmount: 15, amountUnit: 'fl_oz', areaValue: 5000, areaUnit: 'sqft' }],
    selectedProtocolActionLabels: [actions[0]],
    actionScopeByLabel: {
      [actions[0]]: { scope: 'exterior', treatmentApplied: false },
    },
  }));
  mount();
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  fireEvent.click(await screen.findByRole('button', { name: /complete & send recap/i }));
  expect(screen.getByRole('dialog', { name: 'Confirmation' }).textContent).toContain(message);
  expect(submit).not.toHaveBeenCalled();
});

it('does not count retired lawn actions that the submitted report removes', async () => {
  const retiredActions = Array.from({ length: 20 }, (_, i) => `Retired lawn action ${i + 1}.`);
  const activeMarker = '[Action] Inspected the current service area.';
  localStorage.setItem(`waves_completion_draft_${service.id}`, JSON.stringify({
    serviceId: service.id, savedAt: Date.now(),
    notes: `${retiredActions.map((label) => `[Protocol] ${label}`).join('\n')}\n${activeMarker}`,
    selectedProducts: [{ productId: 'test-k', rate: 3, rateUnit: 'fl_oz', totalAmount: 15, amountUnit: 'fl_oz', areaValue: 5000, areaUnit: 'sqft' }],
    selectedProtocolActionLabels: retiredActions,
  }));
  mount();
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  fireEvent.click(await screen.findByRole('button', { name: /complete & send recap/i }));

  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(screen.queryByText(/Shorten these before submitting/)).toBeNull();
  expect(submit.mock.calls[0][1]).toMatchObject({
    protocolActionsCompleted: [], technicianNotes: activeMarker,
  });
});

it('does not validate a long retired specialty marker that is excluded from the request', async () => {
  const specialtyService = {
    ...service, id: 'specialty-long-retired', serviceType: 'Mud Dauber Removal',
    completionProfile: { serviceKey: 'mud_dauber_removal', requiresProducts: false },
  };
  const retiredAction = `Retired specialty action ${'x'.repeat(241)}`;
  localStorage.setItem(`waves_completion_draft_${specialtyService.id}`, JSON.stringify({
    serviceId: specialtyService.id, savedAt: Date.now(),
    notes: `[Protocol] ${retiredAction}`,
    selectedProducts: [], selectedProtocolActionLabels: [retiredAction],
  }));
  render(<CompletionPanel service={specialtyService} products={catalog} onClose={() => {}} onSubmit={submit} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  fireEvent.click(screen.getByRole('button', { name: /complete & send recap/i }));

  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(screen.queryByText(/Shorten these before submitting/)).toBeNull();
  expect(submit.mock.calls[0][1]).toMatchObject({
    protocolActionsCompleted: [], technicianNotes: '',
  });
});

it('keeps saved scope for a visible restored catalog action', async () => {
  const action = 'Completed the documented lawn insect-control application.';
  localStorage.setItem(`waves_completion_draft_${service.id}`, JSON.stringify({
    serviceId: service.id, savedAt: Date.now(), notes: `[Protocol] ${action}`,
    selectedProducts: [{ productId: 'test-k', rate: 3, rateUnit: 'fl_oz', totalAmount: 15, amountUnit: 'fl_oz', areaValue: 5000, areaUnit: 'sqft' }],
    areasServiced: ['Front yard'], selectedProtocolActionLabels: [action],
    actionScopeByLabel: { [action]: { scope: 'exterior', treatmentApplied: true } },
    chipLinesDetached: false,
  }));
  mount();
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  fireEvent.click(screen.getByRole('button', { name: /complete & send recap/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0][1]).toMatchObject({
    protocolActionsCompleted: [action],
    protocolActionScopesCompleted: [{ label: action, scope: 'exterior', treatmentApplied: true }],
  });
});

it('drops a restored lawn action the current allowlist no longer offers even with saved scope provenance', async () => {
  // No appointment-plan defaults here (defaultsEnabled stays false), so the
  // panel falls through to the legacy completion-actions fetch and sets
  // protocolActionsLoaded=true against a real (non-empty) list — same path
  // the "keeps saved scope" test above exercises with an empty list.
  const label = 'Retired granular lawn treatment';
  const currentLabel = 'Applied granular fertilizer';
  // Lawn closeouts list only product-backed rows from this endpoint (see
  // the `rows.filter((a) => a?.product?.id)` comment above) — the current
  // action needs a `product` to survive that filter and land in
  // `protocolActions`.
  completionActions = {
    actions: [{ id: 'lawn-current', label: currentLabel, note: currentLabel, raw: currentLabel, scope: 'exterior', treatmentApplied: true, product: { id: 'current-lawn-product' } }],
  };
  localStorage.setItem(`waves_completion_draft_${service.id}`, JSON.stringify({
    serviceId: service.id, savedAt: Date.now(), notes: `[Protocol] ${label}`,
    selectedProducts: [{ productId: 'test-k', rate: 3, rateUnit: 'fl_oz', totalAmount: 15, amountUnit: 'fl_oz', areaValue: 5000, areaUnit: 'sqft' }],
    areasServiced: ['Front yard'], selectedProtocolActionLabels: [label],
    // A saved scope from before the protocol/appointment plan changed must
    // not bypass a successfully loaded current list that no longer offers
    // this label (codex P2 #5051, SchedulePage.jsx:16838).
    actionScopeByLabel: { [label]: { scope: 'exterior', treatmentApplied: true } },
    chipLinesDetached: false,
  }));
  mount();
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  // Wait for the loaded (non-empty) current list to actually land, not just
  // for the request to have fired.
  await screen.findByText(currentLabel);
  fireEvent.click(screen.getByRole('button', { name: /complete & send recap/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0][1].protocolActionsCompleted).not.toContain(label);
  expect(submit.mock.calls[0][1].technicianNotes).not.toContain(label);
});

it.each(['marker', 'mixed-case marker', 'generated'])('omits retired lawn actions without saved choice or scope provenance: %s', async (mode) => {
  const retiredAction = 'Retired planned lawn application.';
  const generated = mode === 'generated';
  const markerAction = mode === 'mixed-case marker' ? retiredAction.toUpperCase() : retiredAction;
  localStorage.setItem(`waves_completion_draft_${service.id}`, JSON.stringify({
    serviceId: service.id, savedAt: Date.now(),
    notes: generated ? 'WHAT WE DID:\nDocumented this visit.' : `Handwritten visit note.\n[Protocol] ${markerAction}`,
    preGenerationNotes: `[Protocol] ${markerAction}`,
    selectedProducts: [{ productId: 'test-k', rate: 3, rateUnit: 'fl_oz', totalAmount: 15, amountUnit: 'fl_oz', areaValue: 5000, areaUnit: 'sqft' }],
    areasServiced: ['Front yard'], selectedProtocolActionLabels: [retiredAction],
    chipLinesDetached: generated,
  }));
  mount();
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  await waitFor(() => expect(fetch.mock.calls.some(([url]) => url.includes('completion-actions'))).toBe(true));
  fireEvent.click(screen.getByRole('button', { name: /complete & send recap/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0][1].protocolActionsCompleted).not.toContain(retiredAction);
  expect(submit.mock.calls[0][1].technicianNotes).not.toContain(markerAction);
});

it('omits a generated-draft action outside the current specialty preset', async () => {
  const specialtyService = {
    ...service, id: 'specialty-visit', serviceType: 'Mud Dauber Removal',
    completionProfile: { serviceKey: 'mud_dauber_removal', requiresProducts: false },
  };
  const retiredAction = 'Retired specialty protocol action';
  localStorage.setItem(`waves_completion_draft_${specialtyService.id}`, JSON.stringify({
    serviceId: specialtyService.id, savedAt: Date.now(),
    notes: 'WHAT WE DID:\nDocumented the visit.\nWHAT WE FOUND:\nNo active work recorded.',
    selectedProducts: [], areasServiced: [], selectedProtocolActionLabels: [retiredAction], chipLinesDetached: true,
  }));
  render(<CompletionPanel service={specialtyService} products={catalog} onClose={() => {}} onSubmit={submit} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  fireEvent.click(screen.getByRole('button', { name: /complete & send recap/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0][1].protocolActionsCompleted).toEqual([]);
});

it.each([false, true])('requires visit facts beyond a typed treatment target: companion=%s', async (companion) => {
  const targetKey = companion ? 'treatment_target' : 'target_pest';
  const schema = { type: 'one_time_pest_treatment', fields: [
    { key: targetKey, label: 'Target pest', type: 'text', placeholder: 'Synthetic target' },
    { key: 'work_completed', label: 'Work completed', type: 'text', placeholder: 'Synthetic work' },
  ] };
  render(<CompletionPanel service={{ ...service, serviceType: 'One-Time Pest Treatment', waveguardTier: null,
    completionProfile: { serviceKey: 'one_time_pest_treatment', requiresProducts: false, ...(!companion && { findingsType: schema.type }) },
    ...(companion ? { companionSchemas: [schema] } : { findingsSchema: schema }),
  }} products={[]} onClose={() => {}} onSubmit={submit} />);
  fireEvent.change((await screen.findAllByPlaceholderText('Synthetic target'))[0], { target: { value: 'Ants' } });
  const generate = () => screen.getAllByRole('button', { name: /generate ai/i });
  fireEvent.click(generate()[0]);
  expect(screen.getAllByRole('dialog', { name: 'Confirmation' })).toHaveLength(1);
  await act(async () => { fireEvent.click(within(screen.getByRole('dialog', { name: 'Confirmation' })).getByRole('button', { name: 'OK' })); });
  expect(fetch.mock.calls.some(([url]) => url.includes('generate-report'))).toBe(false);
  fireEvent.change(screen.getAllByPlaceholderText('Synthetic work')[0], { target: { value: 'Inspected the kitchen.' } });
  fireEvent.click(generate()[0]);
  await waitFor(() => expect(fetch.mock.calls.some(([url]) => url.includes('generate-report'))).toBe(true));
  const request = JSON.parse(fetch.mock.calls.find(([url]) => url.includes('generate-report'))[1].body);
  expect(companion ? request.companionFindings[0].values : request.structuredFindings.values)
    .toEqual({ [targetKey]: 'Ants', work_completed: 'Inspected the kitchen.' });
});

it('sends the recorded application method, scope and edited measurement to Generate', async () => {
  defaultsEnabled = true;
  mount();
  await waitFor(() => expect(screen.getByPlaceholderText('Sq ft').value).toBe('5000'));
  fireEvent.change(screen.getByPlaceholderText('Sq ft'), { target: { value: '4000' } });
  fireEvent.click(screen.getAllByRole('button', { name: /generate ai/i })[0]);
  await waitFor(() => expect(fetch.mock.calls.some(([url]) => url.includes('generate-report'))).toBe(true));
  const request = JSON.parse(fetch.mock.calls.find(([url]) => url.includes('generate-report'))[1].body);
  expect(request.products).toEqual([expect.objectContaining({
    productId: 'test-k',
    applicationMethod: 'broadcast_spray',
    applicationArea: 'Front yard, Back yard, Side yards',
    areaValue: '4000',
    areaUnit: 'sqft',
  })]);
});

it.each(['after generation', 'during generation', 'with a recorded measurement'])('reconciles a delayed treatment trace %s', async (timing) => {
  const visit = { ...service, serviceType: 'Quarterly Pest Control Service', waveguardTier: null,
    completionProfile: { serviceKey: 'pest_recurring', requiresProducts: true } };
  const originalNotes = 'Inspected and treated the exterior perimeter.';
  const report = 'WHAT WE DID:\nTreated the exterior perimeter.\nWHAT WE FOUND:\nRecorded the visit conditions.';
  const measured = timing === 'with a recorded measurement';
  localStorage.setItem(`waves_completion_draft_${visit.id}`, JSON.stringify({
    serviceId: visit.id, savedAt: Date.now(), notes: originalNotes,
    selectedProducts: [{ productId: 'test-k', name: products[0].name, rate: 3, rateUnit: 'fl_oz',
      totalAmount: 3, amountUnit: 'fl_oz', applicationMethod: 'perimeter_spray',
      areaValue: measured ? 100 : '', areaUnit: 'linear_ft' }],
  }));
  let releaseTrace;
  let releaseReport;
  const trace = new Promise((resolve) => { releaseTrace = resolve; });
  const generated = new Promise((resolve) => { releaseReport = resolve; });
  const originalFetch = fetch.getMockImplementation();
  fetch.mockImplementation((url, options) => {
    if (url.includes('treatment-zone')) return Promise.resolve({ ok: true, json: () => trace });
    if (url.includes('generate-report')) return Promise.resolve({ ok: true, json: () => generated });
    return originalFetch(url, options);
  });
  render(<CompletionPanel service={visit} products={products} onClose={() => {}} onSubmit={submit} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  const notes = screen.getByPlaceholderText(/Notes about this service/);
  await waitFor(() => expect(notes.value).toBe(originalNotes));
  fireEvent.click(screen.getAllByRole('button', { name: /generate ai/i })[0]);
  await waitFor(() => expect(fetch.mock.calls.some(([url]) => url.includes('generate-report'))).toBe(true));
  if (timing === 'during generation') {
    await act(async () => releaseTrace({ treatmentZone: { linear_ft: 240 } }));
    await waitFor(() => expect(screen.getByPlaceholderText('Linear ft').value).toBe('240'));
    await act(async () => releaseReport({ report }));
  } else {
    await act(async () => releaseReport({ report }));
    await waitFor(() => expect(notes.value).toBe(report));
    await act(async () => releaseTrace({ treatmentZone: { linear_ft: 240 } }));
  }
  await waitFor(() => expect(screen.getByPlaceholderText('Linear ft').value).toBe(measured ? '100' : '240'));
  await waitFor(() => expect(notes.value).toBe(measured ? report : originalNotes));
  if (!measured) expect(screen.getByText(/the draft\s+was cleared/)).toBeTruthy();
}, 15000);

it('prefills the engine mix and submits findings and inspection actions once, with edited quantities', async () => {
  mount();
  await waitFor(() => expect(screen.getByPlaceholderText('Total').value).toBe('15'));
  expect(screen.getByPlaceholderText('Sq ft').value).toBe('5000');
  expect(screen.queryByText('Add lawn length photo')).toBeNull();
  fireEvent.change(screen.getByPlaceholderText('Sq ft'), { target: { value: '4000' } });
  expect(screen.getByPlaceholderText('Total').value).toBe('12');
  const statement = 'Leaf spotting consistent with gray leaf spot was observed.';
  fireEvent.change(screen.getByLabelText('Finding', { exact: true }), { target: { value: statement } });
  fireEvent.change(screen.getByLabelText('Location', { exact: true }), { target: { value: 'Back yard' } });
  fireEvent.click(screen.getByText('Add finding to report'));
  fireEvent.change(screen.getByText('Add protocol action...').parentElement, { target: { value: 'lawn-field-3' } });
  fireEvent.click(screen.getByRole('button', { name: /complete & send recap/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  const body = submit.mock.calls[0][1];
  expect(body.products).toHaveLength(1);
  expect(body.products[0]).toMatchObject({ productId: 'test-k', rate: 3, totalAmount: 12, areaValue: '4000', applicationArea: 'Front yard, Back yard, Side yards' });
  expect(body.observations).toEqual([`${statement} Location: Back yard.`]);
  expect(body.structuredObservations).toEqual(body.observations);
  expect(body.protocolActionsCompleted).toEqual(['Tested irrigation coverage']);
  expect(body).not.toHaveProperty('gaugePhoto');
});

it('keeps the existing defaults when the server flag is disabled, even with a query override', async () => {
  improvementsEnabled = false;
  await refetchFlags();
  window.history.replaceState({}, '', '/?completionImprovements=1');
  mount();
  await screen.findByText('Assessment confirmed');
  expect(screen.queryByPlaceholderText('Total')).toBeNull();
  expect(screen.queryByRole('group', { name: 'Lawn findings' })).toBeNull();
});

it('preserves an intentionally empty product list restored before the plan arrives', async () => {
  delayPlan = true;
  localStorage.setItem(`waves_completion_draft_${service.id}`, JSON.stringify({
    serviceId: service.id, savedAt: Date.now(), notes: 'Draft inspection notes',
    selectedProducts: [], areasServiced: [],
  }));
  mount();
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  await waitFor(() => expect(planResolvers.length).toBeGreaterThan(0));
  delayPlan = false;
  await act(async () => { planResolvers.forEach((resolve) => resolve()); });
  await screen.findByText('Assessment confirmed');
  await waitFor(() => expect(screen.queryByText('Loading treatment plan…')).toBeNull());
  expect(screen.queryByPlaceholderText('Total')).toBeNull();
});

it.each([false, true])('refreshes untouched plan defaults while preserving edits=%s', async (edited) => {
  const view = mount();
  await waitFor(() => expect(screen.getByPlaceholderText('Total').value).toBe('15'));
  if (edited) fireEvent.change(screen.getByPlaceholderText('Total'), { target: { value: '12' } });
  mixAmount = 10;
  view.rerender(<CompletionPanel service={{ ...service, id: 'plan-refresh' }} products={products} onClose={() => {}} onSubmit={submit} />);
  await waitFor(() => expect(fetch.mock.calls.some(([url]) => url.includes('treatment-plans/plan-refresh'))).toBe(true));
  await waitFor(() => expect(screen.getByPlaceholderText('Total').value).toBe(edited ? '12' : '10'));
});


it.each(['Commercial', 'One-Time', null])('does not seed residential products for a %s lawn visit', async (waveguardTier) => {
  render(<CompletionPanel service={{ ...service, waveguardTier }} products={products} onClose={() => {}} onSubmit={submit} />);
  await screen.findByText('Assessment confirmed');
  await waitFor(() => expect(screen.queryByText('Loading treatment plan…')).toBeNull());
  expect(screen.queryByPlaceholderText('Total')).toBeNull();
});


it('prunes an out-of-line tip restored after the current lawn library has loaded', async () => {
  localStorage.setItem(`waves_completion_draft_${service.id}`, JSON.stringify({
    serviceId: service.id, savedAt: Date.now(), notes: 'Synthetic saved draft',
    selectedProducts: [{ productId: 'test-k', rate: 3, rateUnit: 'fl_oz', totalAmount: 15, amountUnit: 'fl_oz', areaValue: 5000, areaUnit: 'sqft' }],
    selectedTipIds: ['moisture_ac_drip', 'lawn_water_morning'], areasServiced: ['Front yard'],
  }));
  mount();
  await waitFor(() => { const box = screen.getByLabelText('Search tips'); if (box.placeholder) throw new Error('tips still loading'); return box; });
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  await screen.findByText('Assessment confirmed');
  fireEvent.click(screen.getByRole('button', { name: /complete & send recap/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0][1].techTips.ids).toEqual(['lawn_water_morning']);
});

// Non-typed Tree & Shrub loads the appointment month's own protocol list.
const shrubsOn = (scheduledDate, serviceType = 'Tree & Shrub Care') => ({ ...service, serviceType, completionProfile: { serviceKey: 'tree_shrub' }, scheduledDate, waveguardTier: null });
const monthList = (visit, month, label, programKey = 'tree_shrub') => ({ programKey, visit: { visit, month }, actions: [{ id: `visit-${visit}`, label, note: label, raw: label }] });
const saveDraft = (visit, draft) => localStorage.setItem(`waves_completion_draft_${visit.id}`, JSON.stringify({
  serviceId: visit.id, savedAt: Date.now(), visitOutcome: 'incomplete', ...draft,
}));
async function restoreAndSubmit(visit, listLabel) {
  render(<CompletionPanel service={visit} products={[]} onClose={() => {}} onSubmit={submit} />);
  await screen.findByRole('option', { name: new RegExp(listLabel) });
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
}
async function submittedBody() {
  fireEvent.click(screen.getByRole('button', { name: /mark visit incomplete/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  return submit.mock.calls[0][1];
}

it('drops a restored tree & shrub protocol action the month\'s current list no longer offers', async () => {
  const visit = shrubsOn('2026-05-12');
  completionActions = monthList(5, 'May', 'May palm fertilizer');
  saveDraft(visit, {
    notes: '[Protocol] Retired May line\n[Protocol] May palm fertilizer\n[Protocol] Pruned dead fronds',
    selectedProtocolActionLabels: ['Retired May line', 'May palm fertilizer'],
  });
  await restoreAndSubmit(visit, 'May palm fertilizer');
  expect(fetch.mock.calls.some(([url]) => url.includes('completion-actions') && url.includes('month=May'))).toBe(true);
  const body = await submittedBody();
  expect(body.protocolActionsCompleted).toEqual(['May palm fertilizer']);
  // The route reads [Protocol] markers back out of the notes: the dropped
  // marker leaves with its label; the tech's own typed line stays.
  expect(body.technicianNotes).toBe('[Protocol] May palm fertilizer\n[Protocol] Pruned dead fronds');
  expect(body.treeShrubCompletion.customerNote).not.toContain('Retired');
});

it.each([
  ['tree & shrub', 'Tree & Shrub Care'],
  ['palm care, which runs the tree & shrub program,', 'Palm Care'],
])('a restored %s action the month\'s list doesn\'t offer is dropped and the report written from it is cleared', async (_, serviceType) => {
  const visit = shrubsOn('2026-05-12', serviceType);
  completionActions = monthList(5, 'May', 'May palm fertilizer');
  // Saved after Generate under another visit's list (the visit moved months,
  // or the protocol changed): the notes are the untouched AI report, the
  // pre-generation notes still carry that list's chip marker.
  const report = 'WHAT WE DID:\nApplied palm fertilizer.\nWHAT WE FOUND:\nPalms looked healthy.';
  saveDraft(visit, {
    notes: report, generatedReportText: report, aiReportUsed: true, chipLinesDetached: true,
    preGenerationNotes: '[Protocol] Earlier palm fertilizer\nChecked the side-yard palms.',
    selectedProtocolActionLabels: ['Earlier palm fertilizer'],
  });
  await restoreAndSubmit(visit, 'May palm fertilizer');
  expect(screen.getByText(/the draft\s+was cleared/)).toBeTruthy();
  expect(screen.queryByText(/Earlier palm fertilizer/)).toBeNull();
  const body = await submittedBody();
  expect(body.protocolActionsCompleted).toEqual([]);
  expect(body.technicianNotes).toBe('Checked the side-yard palms.');
});

it('a restored tree & shrub action the month\'s list still offers is kept', async () => {
  const visit = shrubsOn('2026-01-13');
  completionActions = monthList(1, 'Jan', 'January palm fertilizer');
  saveDraft(visit, {
    notes: '[Protocol] January palm fertilizer',
    selectedProtocolActionLabels: ['January palm fertilizer'],
  });
  await restoreAndSubmit(visit, 'January palm fertilizer');
  const body = await submittedBody();
  expect(body.protocolActionsCompleted).toEqual(['January palm fertilizer']);
  expect(body.technicianNotes).toBe('[Protocol] January palm fertilizer');
});

// Restore clicked while the completion list is still loading: only the list
// can say whether the program is month-keyed, so reconciling waits for it.
function holdCompletionList() {
  let release;
  actionsGate = new Promise((resolve) => { release = resolve; });
  return () => release();
}
const detachedReportDraft = (report, preGenerationNotes, label) => ({
  notes: report, generatedReportText: report, aiReportUsed: true, chipLinesDetached: true,
  preGenerationNotes, selectedProtocolActionLabels: [label],
});

it('a tree & shrub draft restored before its list arrives is reconciled once the list lands', async () => {
  const releaseList = holdCompletionList();
  completionActions = monthList(5, 'May', 'May palm fertilizer');
  const visit = shrubsOn('2026-05-12');
  const report = 'WHAT WE DID:\nApplied palm fertilizer.\nWHAT WE FOUND:\nPalms looked healthy.';
  saveDraft(visit, detachedReportDraft(report, '[Protocol] Earlier palm fertilizer\nChecked the side-yard palms.', 'Earlier palm fertilizer'));
  render(<CompletionPanel service={visit} products={[]} onClose={() => {}} onSubmit={submit} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  releaseList();
  await screen.findByText(/the draft\s+was cleared/);
  const body = await submittedBody();
  expect(body.protocolActionsCompleted).toEqual([]);
  expect(body.technicianNotes).toBe('Checked the side-yard palms.');
});

it('a palm injection action its "Any" list doesn\'t offer is kept with its report: those visits are not month-keyed', async () => {
  const releaseList = holdCompletionList();
  completionActions = monthList(1, 'Any', 'Injected palm trunk', 'palm_injection');
  const visit = shrubsOn('2026-05-12', 'Palm Injection');
  const report = 'WHAT WE DID:\nChecked the trunk ports.\nWHAT WE FOUND:\nCrown looked healthy.';
  saveDraft(visit, detachedReportDraft(report, '[Protocol] Checked trunk ports', 'Checked trunk ports'));
  render(<CompletionPanel service={visit} products={[]} onClose={() => {}} onSubmit={submit} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  releaseList();
  await screen.findByRole('option', { name: /Injected palm trunk/ });
  const body = await submittedBody();
  expect(screen.queryByText(/the draft\s+was cleared/)).toBeNull();
  expect(body.protocolActionsCompleted).toEqual(['Checked trunk ports']);
  expect(body.technicianNotes).toBe(report);
});

it('a draft restored after its completion list failed keeps its protocol action', async () => {
  failActions = true;
  const visit = shrubsOn('2026-05-12');
  saveDraft(visit, { notes: '[Protocol] Earlier palm fertilizer', selectedProtocolActionLabels: ['Earlier palm fertilizer'] });
  render(<CompletionPanel service={visit} products={[]} onClose={() => {}} onSubmit={submit} />);
  await screen.findByText('Protocol actions unavailable.');
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  const body = await submittedBody();
  expect(body.protocolActionsCompleted).toEqual(['Earlier palm fertilizer']);
  expect(body.technicianNotes).toBe('[Protocol] Earlier palm fertilizer');
});


it('shows the last visit\'s four scores and overall score for every user, without the per-user setting', async () => {
  improvementsEnabled = false;
  await refetchFlags();
  lastVisit = { date: '2026-07-10', overall: 76, scores: { turf_density: 80, weed_suppression: 81, color_health: 82, stress_damage: 60 } };
  mount();
  const card = await screen.findByLabelText('Last visit scores');
  expect(card.textContent).toContain('Jul 10, 2026');
  expect(screen.getByTestId('lawn-last-visit-overall').textContent).toBe('76/100');
  expect(screen.getByTestId('lawn-last-visit-turf_density').textContent).toBe('Density80/100');
  expect(screen.getByTestId('lawn-last-visit-weed_suppression').textContent).toBe('Weed control81/100');
  expect(screen.getByTestId('lawn-last-visit-color_health').textContent).toBe('Color82/100');
  expect(screen.getByTestId('lawn-last-visit-stress_damage').textContent).toBe('Condition60/100');
});

it('says today sets the baseline when no earlier visit was confirmed', async () => {
  lastVisit = null;
  mount();
  const card = await screen.findByLabelText('Last visit scores');
  expect(card.textContent).toContain('Today sets the baseline');
});

const enableDefaults = () => { defaultsEnabled = true; catalog = [...products, secondProduct]; };
const totals = () => screen.getAllByPlaceholderText('Total');

it('uses the appointment plan and scoped progress without fetching static actions or customer-wide scores', async () => {
  enableDefaults();
  mount();
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['15', '10']));
  expect(screen.getByLabelText('Area for this visit (sq ft)').value).toBe('5000');
  expect(screen.getByLabelText('Lawn visit plan').textContent).toContain('+21 points from baseline');
  expect(fetch.mock.calls.some(([url]) => /completion-actions|lawn-assessment\/history/.test(url))).toBe(false);
});

it('updates untouched products and areas while keeping a manually entered amount', async () => {
  enableDefaults();
  mount();
  await waitFor(() => expect(totals()).toHaveLength(2));
  fireEvent.change(totals()[0], { target: { value: '7' } });
  fireEvent.change(screen.getByLabelText('Area for this visit (sq ft)'), { target: { value: '4000' } });
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['7', '8']));
  expect(screen.getAllByPlaceholderText('Sq ft').map(input => input.value)).toEqual(['4000', '4000']);
  fireEvent.click(screen.getByRole('button', { name: /complete & send recap/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0][1].products.map(row => Number(row.totalAmount))).toEqual([7, 8]);
  expect(submit.mock.calls[0][1].lawnProtocolCompletion).toEqual({ treatedSqft: 4000 });
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('/build')).map(([, options]) => JSON.parse(options.body)))
    .toEqual([{ completionDefaults: true, lawnSqft: 4000 }]);
});

it('keeps removed defaults out of the plan after refresh and submits them as skipped products, named from the catalog when the refreshed plan no longer lists them', async () => {
  enableDefaults();
  mount();
  await waitFor(() => expect(totals()).toHaveLength(2));
  fireEvent.click(screen.getAllByRole('button', { name: 'Remove product' })[0]);
  // The refreshed plan drops the removed product entirely (Codex #4113 P2):
  // its id must still reach the server's unlisted-skip audit with a name.
  catalog = [secondProduct];
  fireEvent.click(screen.getByRole('button', { name: 'Refresh plan' }));
  await waitFor(() => expect(screen.queryByText('Updating plan suggestions…')).toBeNull());
  expect(totals()).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: /complete & send recap/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0][1].lawnProtocolCompletion).toEqual({
    treatedSqft: 5000,
    skippedProducts: [{ productId: products[0].id, productName: products[0].name }],
  });
});

it('preserves a per-product treated-area override when the visit area changes', async () => {
  enableDefaults();
  mount();
  await waitFor(() => expect(totals()).toHaveLength(2));
  fireEvent.change(screen.getAllByPlaceholderText('Sq ft')[0], { target: { value: '1000' } });
  fireEvent.change(screen.getByLabelText('Area for this visit (sq ft)'), { target: { value: '4000' } });
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['3', '8']));
  expect(screen.getAllByPlaceholderText('Sq ft').map(input => input.value)).toEqual(['1000', '4000']);
});

it('restores removals and manual amounts after a reload without reseeding', async () => {
  enableDefaults();
  const view = mount();
  await waitFor(() => expect(totals()).toHaveLength(2));
  fireEvent.click(screen.getAllByRole('button', { name: 'Remove product' })[0]);
  fireEvent.change(totals()[0], { target: { value: '9' } });
  await waitFor(() => expect(JSON.parse(localStorage.getItem(`waves_completion_draft_${service.id}`)).selectedProducts[0].totalAmount).toBe('9'));
  view.unmount();
  mount();
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['9']));
  fireEvent.click(screen.getByRole('button', { name: 'Refresh plan' }));
  await waitFor(() => expect(screen.queryByText('Updating plan suggestions…')).toBeNull());
  expect(totals().map(input => input.value)).toEqual(['9']);
});

it('ignores an older area response arriving after the latest request', async () => {
  enableDefaults();
  mount();
  await waitFor(() => expect(totals()).toHaveLength(2));
  delayPlan = true;
  fireEvent.change(screen.getByLabelText('Area for this visit (sq ft)'), { target: { value: '4000' } });
  await waitFor(() => expect(planResolvers).toHaveLength(1));
  fireEvent.change(screen.getByLabelText('Area for this visit (sq ft)'), { target: { value: '3000' } });
  await waitFor(() => expect(planResolvers).toHaveLength(2));
  await act(async () => { planResolvers[1](); });
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['9', '6']));
  await act(async () => { planResolvers[0](); });
  expect(totals().map(input => input.value)).toEqual(['9', '6']);
});

it('clears derived amounts on a failed refresh while preserving recorded manual amounts', async () => {
  enableDefaults();
  mount();
  await waitFor(() => expect(totals()).toHaveLength(2));
  fireEvent.change(totals()[0], { target: { value: '7' } });
  failPlan = true;
  fireEvent.click(screen.getByRole('button', { name: 'Refresh plan' }));
  await screen.findByText('Plan could not be refreshed. Enter actual amounts or retry.');
  expect(totals().map(input => input.value)).toEqual(['7', '']);
});

it('clearing the visit area clears calculated quantities and never restores the catalog rate', async () => {
  enableDefaults();
  mount();
  await waitFor(() => expect(totals()).toHaveLength(2));
  fireEvent.change(screen.getByLabelText('Area for this visit (sq ft)'), { target: { value: '' } });
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['', '']));
  expect(screen.getAllByPlaceholderText('Sq ft').map(input => input.value)).toEqual(['', '']);
});

it('a partial visit inherits the remaining zones and clears unmeasured whole-lawn area', async () => {
  enableDefaults();
  mount();
  await waitFor(() => expect(totals()).toHaveLength(2));
  const areas = document.getElementById('cp-areas-treated-desktop');
  fireEvent.click(areas);
  fireEvent.click(within(areas.parentElement).getByRole('button', { name: 'Back yard', exact: true }));
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['', '']));
  expect(screen.getByLabelText('Area for this visit (sq ft)').value).toBe('');
  fireEvent.change(screen.getByLabelText('Area for this visit (sq ft)'), { target: { value: '2000' } });
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['6', '4']));
  fireEvent.click(screen.getByRole('button', { name: /complete & send recap/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0][1].products.map(row => row.applicationArea)).toEqual(['Front yard, Side yards', 'Front yard, Side yards']);
});

it('changing visits drops the first visit’s manual quantities and removed defaults', async () => {
  enableDefaults();
  const view = mount();
  await waitFor(() => expect(totals()).toHaveLength(2));
  fireEvent.change(totals()[0], { target: { value: '7' } });
  fireEvent.click(screen.getAllByRole('button', { name: 'Remove product' })[1]);
  view.rerender(<CompletionPanel service={{ ...service, id: 'second-visit' }} products={catalog} onClose={() => {}} onSubmit={submit} />);
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['15', '10']));
});

it('an initial plan outage cannot fall back to customer-wide history or static lawn products', async () => {
  enableDefaults();
  failPlan = true;
  mount();
  await screen.findByText('Lawn plan unavailable.');
  expect(fetch.mock.calls.some(([url]) => /completion-actions|lawn-assessment\/history/.test(url))).toBe(false);
  expect(screen.queryByPlaceholderText('Total')).toBeNull();
  failPlan = false;
  fireEvent.click(screen.getByRole('button', { name: 'Retry plan' }));
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['15', '10']));
});

it.each(['calculated', 'manual-amount', 'manual-unit', 'spoons', 'partial-zones', 'measured-zones'])('a manually added product keeps area and quantity aligned: %s', async mode => {
  enableDefaults();
  const added = { id: 'manual-product', name: 'Fixture optional product', category: 'adjuvant', rate_unit: 'fl_oz' };
  render(<CompletionPanel service={service} products={[...catalog, added]} onClose={() => {}} onSubmit={submit} />);
  await waitFor(() => expect(totals()).toHaveLength(2));
  fireEvent.change(screen.getByLabelText('Search products'), { target: { value: added.name } });
  fireEvent.click(screen.getByText(added.name));
  await waitFor(() => expect(totals()).toHaveLength(3));
  fireEvent.change(screen.getAllByPlaceholderText('Rate')[2], { target: { value: '1' } });
  expect(totals()[2].value).toBe('5');
  if (mode === 'manual-amount') fireEvent.change(totals()[2], { target: { value: '7' } });
  if (mode === 'manual-unit') fireEvent.change(within(totals()[2].parentElement).getAllByRole('combobox')[1], { target: { value: 'gal' } });
  // spoons: under lawn defaults tsp is a unit change like any other, so the
  // derived 5 fl oz is withdrawn for the actual, never kept under tsp.
  if (mode === 'spoons') {
    fireEvent.change(within(totals()[2].parentElement).getAllByRole('combobox')[1], { target: { value: 'tsp' } });
    expect(totals()[2].value).toBe('');
  }
  if (mode === 'measured-zones') {
    fireEvent.change(within(totals()[2].parentElement).getByPlaceholderText('Sq ft'), { target: { value: '1000' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Back yard', exact: true }).at(-1));
    expect(totals()[2].value).toBe('1');
  }
  if (mode === 'partial-zones') {
    fireEvent.click(screen.getAllByRole('button', { name: 'Back yard', exact: true }).at(-1));
    expect(totals()[2].value).toBe('');
    expect(screen.getAllByPlaceholderText('Sq ft')[2].value).toBe('');
  }
  fireEvent.change(screen.getByLabelText('Area for this visit (sq ft)'), { target: { value: '4000' } });
  await waitFor(() => expect(screen.getAllByPlaceholderText('Sq ft')[2].value).toBe(mode === 'partial-zones' ? '' : mode === 'measured-zones' ? '1000' : '4000'));
  // manual-unit: the derived 5 was fl oz; under the tech's gallons it is
  // withdrawn rather than kept or re-derived (Codex r8 P1).
  const expectedAmount = { calculated: '4', 'manual-amount': '7', 'manual-unit': '', spoons: '', 'partial-zones': '', 'measured-zones': '1' }[mode];
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['12', '8', expectedAmount]));
  if (mode === 'manual-unit') expect(within(totals()[2].parentElement).getAllByRole('combobox')[1].value).toBe('gal');
  if (mode === 'spoons') expect(within(totals()[2].parentElement).getAllByRole('combobox')[1].value).toBe('tsp');
});

// A row can read in tsp without that pick being a governed edit: the tech
// picked tsp while the lawn plan was unavailable (defaults off), on a row
// that follows the visit area. When the plan is back and the visit area
// moves, the recalculated total stays in spoons: never the fl oz number
// under the tsp label, a 6x under-record (Codex P1 on #5341).
it('a hand-added row read in tsp follows a visit-area change in tsp', async () => {
  enableDefaults();
  const added = { id: 'manual-product', name: 'Fixture optional product', category: 'adjuvant', rate_unit: 'fl_oz' };
  const panel = () => <CompletionPanel service={service} products={[...catalog, added]} onClose={() => {}} onSubmit={submit} />;
  const view = render(panel());
  await waitFor(() => expect(totals()).toHaveLength(2));
  fireEvent.change(screen.getByLabelText('Search products'), { target: { value: added.name } });
  fireEvent.click(screen.getByText(added.name));
  await waitFor(() => expect(totals()).toHaveLength(3));
  fireEvent.change(screen.getAllByPlaceholderText('Rate')[2], { target: { value: '1' } });
  const key = `waves_completion_draft_${service.id}`;
  const savedRow = () => JSON.parse(localStorage.getItem(key) || '{}').selectedProducts?.find((p) => p.productId === added.id);
  await waitFor(() => expect(Number(savedRow()?.totalAmount)).toBe(5));
  view.unmount();
  const draft = JSON.parse(localStorage.getItem(key));
  draft.selectedProducts = draft.selectedProducts.map((p) => (p.productId === added.id
    ? { ...p, amountUnit: 'tsp', totalAmount: 30, lawnPlanManualFields: (p.lawnPlanManualFields || []).filter((f) => f !== 'amountUnit') }
    : p));
  localStorage.setItem(key, JSON.stringify(draft));
  render(panel());
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  await waitFor(() => expect(totals()).toHaveLength(3));
  expect(totals()[2].value).toBe('30');
  fireEvent.change(screen.getByLabelText('Area for this visit (sq ft)'), { target: { value: '4000' } });
  await waitFor(() => expect(totals()[2].value).toBe('24'));
  expect(within(totals()[2].parentElement).getAllByRole('combobox')[1].value).toBe('tsp');
});

// A hand-added product is ungoverned: its catalog per-1k rate and the derived
// total prefill as on a non-defaults closeout (owner 2026-09-11); the tech
// confirms rather than retypes, and an edit still re-derives / withdraws as
// the manual-add case above pins.
it('a manually added product with a catalog per-1k rate prefills its rate and derived total', async () => {
  enableDefaults();
  const added = { id: 'manual-talak', name: 'Fixture bifenthrin', category: 'insecticide', rate_unit: 'fl_oz', default_rate_per_1000: '0.5000', min_label_rate_per_1000: 0.25, max_label_rate_per_1000: 1 };
  render(<CompletionPanel service={service} products={[...catalog, added]} onClose={() => {}} onSubmit={submit} />);
  await waitFor(() => expect(totals()).toHaveLength(2));
  fireEvent.change(screen.getByLabelText('Search products'), { target: { value: added.name } });
  fireEvent.click(screen.getByText(added.name));
  await waitFor(() => expect(totals()).toHaveLength(3));
  expect(screen.getAllByPlaceholderText('Rate')[2].value).toBe('0.5');
  expect(screen.getAllByPlaceholderText('Sq ft')[2].value).toBe('5000');
  expect(totals()[2].value).toBe('2.5');
  expect(screen.getByText('Suggested from the label rate for the visit area. Confirm the actual amount.')).toBeTruthy();
  expect(screen.getByRole('button', { name: /complete & send recap/i }).disabled).toBe(false);
  fireEvent.change(screen.getByLabelText('Area for this visit (sq ft)'), { target: { value: '4000' } });
  await waitFor(() => expect(totals()[2].value).toBe('2'));
  fireEvent.click(await screen.findByRole('button', { name: /complete & send recap/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0][1].products[2]).toMatchObject({ productId: 'manual-talak', rate: 0.5, rateUnit: 'fl_oz', totalAmount: 2, amountUnit: 'fl_oz', areaValue: '4000' });
});

// A per-gallon rate is a tank concentration; gallons of finished mix turn it
// into an applied quantity. One tank serves the whole mix, so gallons typed on
// one row fill the other per-gallon rows that are still blank.
it('a per-gallon product derives its total from gallons mixed, and shares them across the tank', async () => {
  enableDefaults();
  const taurus = { id: 'manual-taurus', name: 'Fixture termiticide', category: 'insecticide', default_unit: 'fl_oz/gal', default_rate: '0.8' };
  const surfactant = { id: 'manual-surf', name: 'Fixture surfactant', category: 'adjuvant', default_unit: 'fl_oz/gal', default_rate: '0.5' };
  render(<CompletionPanel service={service} products={[...catalog, taurus, surfactant]} onClose={() => {}} onSubmit={submit} />);
  await waitFor(() => expect(totals()).toHaveLength(2));
  let count = 2;
  for (const product of [taurus, surfactant]) {
    fireEvent.change(screen.getByLabelText('Search products'), { target: { value: product.name } });
    fireEvent.click(screen.getByText(product.name));
    count += 1;
    await waitFor(() => expect(totals()).toHaveLength(count));
  }
  // The label band's low end prefills the rate; the total waits for gallons.
  expect(screen.getAllByPlaceholderText('Rate')[2].value).toBe('0.8');
  expect(totals()[2].value).toBe('');
  expect(totals()[3].value).toBe('');
  fireEvent.change(screen.getAllByPlaceholderText('Gal')[0], { target: { value: '25' } });
  await waitFor(() => expect(totals()[2].value).toBe('20'));
  // Typed once: the second per-gallon row took the same tank volume.
  expect(screen.getAllByPlaceholderText('Gal')[1].value).toBe('25');
  expect(totals()[3].value).toBe('12.5');
  // A hand-entered total is the actual and survives a gallons change.
  fireEvent.change(totals()[3], { target: { value: '14' } });
  fireEvent.change(screen.getAllByPlaceholderText('Gal')[0], { target: { value: '30' } });
  await waitFor(() => expect(totals()[2].value).toBe('24'));
  expect(totals()[3].value).toBe('14');
  fireEvent.click(await screen.findByRole('button', { name: /complete & send recap/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0][1].products[2]).toMatchObject({ productId: 'manual-taurus', rate: 0.8, rateUnit: 'fl_oz/gal', totalAmount: 24, amountUnit: 'fl_oz' });
  expect(submit.mock.calls[0][1].products[2].carrierGallons).toBeUndefined();
});

// The other order: gallons first, then a second tank product is remembered.
// Adding it must not ask for the same tank volume again (pre-push audit P1).
it('a per-gallon product added after the gallons were typed joins the same tank', async () => {
  enableDefaults();
  const taurus = { id: 'manual-taurus', name: 'Fixture termiticide', category: 'insecticide', default_unit: 'fl_oz/gal', default_rate: '0.8' };
  const surfactant = { id: 'manual-surf', name: 'Fixture surfactant', category: 'adjuvant', default_unit: 'fl_oz/gal', default_rate: '0.5' };
  render(<CompletionPanel service={service} products={[...catalog, taurus, surfactant]} onClose={() => {}} onSubmit={submit} />);
  await waitFor(() => expect(totals()).toHaveLength(2), { timeout: 5000 });
  fireEvent.change(screen.getByLabelText('Search products'), { target: { value: taurus.name } });
  fireEvent.click(screen.getByText(taurus.name));
  await waitFor(() => expect(totals()).toHaveLength(3));
  fireEvent.change(screen.getAllByPlaceholderText('Gal')[0], { target: { value: '25' } });
  await waitFor(() => expect(totals()[2].value).toBe('20'));
  fireEvent.change(screen.getByLabelText('Search products'), { target: { value: surfactant.name } });
  fireEvent.click(screen.getByText(surfactant.name));
  await waitFor(() => expect(totals()).toHaveLength(4));
  expect(screen.getAllByPlaceholderText('Gal')[1].value).toBe('25');
  expect(totals()[3].value).toBe('12.5');
});

// A correction to the tank must reach the rows that only followed it; a row
// the tech gave its own gallons stops following (pre-push audit P1).
it('a corrected tank volume cascades to followers and spares a row with its own gallons', async () => {
  enableDefaults();
  const taurus = { id: 'manual-taurus', name: 'Fixture termiticide', category: 'insecticide', default_unit: 'fl_oz/gal', default_rate: '0.8' };
  const surfactant = { id: 'manual-surf', name: 'Fixture surfactant', category: 'adjuvant', default_unit: 'fl_oz/gal', default_rate: '0.5' };
  render(<CompletionPanel service={service} products={[...catalog, taurus, surfactant]} onClose={() => {}} onSubmit={submit} />);
  await waitFor(() => expect(totals()).toHaveLength(2), { timeout: 5000 });
  let count = 2;
  for (const product of [taurus, surfactant]) {
    fireEvent.change(screen.getByLabelText('Search products'), { target: { value: product.name } });
    fireEvent.click(screen.getByText(product.name));
    count += 1;
    await waitFor(() => expect(totals()).toHaveLength(count));
  }
  const gal = () => screen.getAllByPlaceholderText('Gal');
  fireEvent.change(gal()[0], { target: { value: '25' } });
  await waitFor(() => expect(totals()[3].value).toBe('12.5'));
  // The follower tracks the correction rather than freezing at 25.
  fireEvent.change(gal()[0], { target: { value: '30' } });
  await waitFor(() => expect(totals()[2].value).toBe('24'));
  expect(gal()[1].value).toBe('30');
  expect(totals()[3].value).toBe('15');
  // Its own gallons make it independent of the next correction.
  fireEvent.change(gal()[1], { target: { value: '10' } });
  await waitFor(() => expect(totals()[3].value).toBe('5'));
  fireEvent.change(gal()[0], { target: { value: '40' } });
  await waitFor(() => expect(totals()[2].value).toBe('32'));
  expect(gal()[1].value).toBe('10');
  expect(totals()[3].value).toBe('5');
});

// Three rows: a follower given its own gallons detaches alone and leaves the
// rows still following the tank owner alone (Codex r1 P1).
it('a follower given its own gallons does not drag the tank\'s other followers', async () => {
  enableDefaults();
  const mk = (id, rate) => ({ id, name: `Fixture tank ${id}`, category: 'insecticide', default_unit: 'fl_oz/gal', default_rate: rate });
  const [a, b, c] = [mk('tank-a', '1'), mk('tank-b', '2'), mk('tank-c', '4')];
  render(<CompletionPanel service={service} products={[...catalog, a, b, c]} onClose={() => {}} onSubmit={submit} />);
  await waitFor(() => expect(totals()).toHaveLength(2), { timeout: 5000 });
  let count = 2;
  for (const product of [a, b, c]) {
    fireEvent.change(screen.getByLabelText('Search products'), { target: { value: product.name } });
    fireEvent.click(screen.getByText(product.name));
    count += 1;
    await waitFor(() => expect(totals()).toHaveLength(count));
  }
  const gal = () => screen.getAllByPlaceholderText('Gal');
  fireEvent.change(gal()[0], { target: { value: '25' } });
  await waitFor(() => expect(totals().slice(2).map(i => i.value)).toEqual(['25', '50', '100']));
  // B goes on its own 10-gallon mix; C stays on A's tank.
  fireEvent.change(gal()[1], { target: { value: '10' } });
  await waitFor(() => expect(totals()[3].value).toBe('20'));
  expect(gal()[2].value).toBe('25');
  expect(totals()[4].value).toBe('100');
  // Clearing B's override rejoins it to A's tank immediately, rather than
  // leaving it blank until A is edited again (Codex r4 P2).
  fireEvent.change(gal()[1], { target: { value: '' } });
  await waitFor(() => expect(gal()[1].value).toBe('25'));
  expect(totals()[3].value).toBe('50');
  fireEvent.change(gal()[1], { target: { value: '10' } });
  await waitFor(() => expect(totals()[3].value).toBe('20'));
  // A second edit on detached B still leaves C alone — typing "12" is two
  // edits, and the first must not make B an owner (pre-push audit P1).
  fireEvent.change(gal()[1], { target: { value: '12' } });
  await waitFor(() => expect(totals()[3].value).toBe('24'));
  expect(gal()[2].value).toBe('25');
  expect(totals()[4].value).toBe('100');
  // A's correction still reaches C, and still not independent B.
  fireEvent.change(gal()[0], { target: { value: '30' } });
  await waitFor(() => expect(totals()[4].value).toBe('120'));
  expect(gal()[1].value).toBe('12');
  expect(totals()[3].value).toBe('24');
  // A follower's dose is labelled by its own rate, never by a hand-picked
  // unit — 160 fl oz, never "160 gal" (pre-push audit P1).
  const cUnit = () => within(totals()[4].parentElement).getAllByRole('combobox')[1];
  fireEvent.change(cUnit(), { target: { value: 'gal' } });
  expect(cUnit().value).toBe('fl_oz');
  fireEvent.change(gal()[0], { target: { value: '40' } });
  await waitFor(() => expect(totals()[4].value).toBe('160'));
  expect(cUnit().value).toBe('fl_oz');
});

// A per-gallon row on a NON-lawn lane (pest perimeter: area unit linear_ft)
// never reached the lawn rate-unit branch, so the tank total and the hidden
// gallons survived the unit change (Codex r1 P1).
it('leaving per-gallon clears the tank on a non-lawn row too', async () => {
  const shrubs = { ...service, serviceType: 'Tree & Shrub Care', completionProfile: { serviceKey: 'tree_shrub', requiresProducts: true }, waveguardTier: null };
  const added = { id: 'manual-demand', name: 'Fixture foliar product', category: 'insecticide', default_unit: 'fl_oz/gal', default_rate: '0.8' };
  render(<CompletionPanel service={shrubs} products={[added]} onClose={() => {}} onSubmit={submit} />);
  fireEvent.change(await screen.findByLabelText('Search products'), { target: { value: added.name } });
  fireEvent.click(screen.getByText(added.name));
  await waitFor(() => expect(totals()).toHaveLength(1));
  fireEvent.change(screen.getAllByPlaceholderText('Gal')[0], { target: { value: '25' } });
  await waitFor(() => expect(totals()[0].value).toBe('20'));
  const unit = () => within(totals()[0].parentElement).getAllByRole('combobox')[0];
  fireEvent.change(unit(), { target: { value: 'g' } });
  expect(totals()[0].value).toBe('');
  expect(screen.queryAllByPlaceholderText('Gal')).toHaveLength(0);
  // Back to per-gallon: no stale 25 gallons revives a quantity.
  fireEvent.change(unit(), { target: { value: 'fl_oz/gal' } });
  expect(screen.getAllByPlaceholderText('Gal')[0].value).toBe('');
  expect(totals()[0].value).toBe('');
});

// A hand-picked amount unit must not relabel a derived tank dose: 0.8 fl oz/gal
// x 30 is not "24 gal" (Codex r1 P1).
it('changing the amount unit withdraws a derived tank total', async () => {
  enableDefaults();
  const added = { id: 'manual-taurus', name: 'Fixture termiticide', category: 'insecticide', default_unit: 'fl_oz/gal', default_rate: '0.8' };
  render(<CompletionPanel service={service} products={[...catalog, added]} onClose={() => {}} onSubmit={submit} />);
  await waitFor(() => expect(totals()).toHaveLength(2), { timeout: 5000 });
  fireEvent.change(screen.getByLabelText('Search products'), { target: { value: added.name } });
  fireEvent.click(screen.getByText(added.name));
  await waitFor(() => expect(totals()).toHaveLength(3));
  fireEvent.change(screen.getAllByPlaceholderText('Gal')[0], { target: { value: '25' } });
  await waitFor(() => expect(totals()[2].value).toBe('20'));
  const amountUnit = () => within(totals()[2].parentElement).getAllByRole('combobox')[1];
  // The unit of a derived tank dose is the rate's: 0.8 fl_oz/gal x 25 is
  // 20 fl oz and can never be relabelled 20 gal, which would deduct the wrong
  // inventory quantity. Entering a total is how the tech takes the unit.
  fireEvent.change(amountUnit(), { target: { value: 'gal' } });
  expect(totals()[2].value).toBe('20');
  expect(amountUnit().value).toBe('fl_oz');
  fireEvent.change(screen.getAllByPlaceholderText('Gal')[0], { target: { value: '30' } });
  expect(totals()[2].value).toBe('24');
  expect(amountUnit().value).toBe('fl_oz');
  fireEvent.change(totals()[2], { target: { value: '26' } });
  fireEvent.change(amountUnit(), { target: { value: 'gal' } });
  expect(totals()[2].value).toBe('26');
  expect(amountUnit().value).toBe('gal');
});

// The governed area and method handlers blank derived totals the plan cannot
// express; a measured tank dose is not one of them (Codex r1 P1).
it('a tank dose survives an application-area and a method change', async () => {
  enableDefaults();
  const added = { id: 'manual-taurus', name: 'Fixture termiticide', category: 'insecticide', default_unit: 'fl_oz/gal', default_rate: '0.8' };
  render(<CompletionPanel service={service} products={[...catalog, added]} onClose={() => {}} onSubmit={submit} />);
  await waitFor(() => expect(totals()).toHaveLength(2), { timeout: 5000 });
  fireEvent.change(screen.getByLabelText('Search products'), { target: { value: added.name } });
  fireEvent.click(screen.getByText(added.name));
  await waitFor(() => expect(totals()).toHaveLength(3));
  fireEvent.change(screen.getAllByPlaceholderText('Gal')[0], { target: { value: '25' } });
  await waitFor(() => expect(totals()[2].value).toBe('20'));
  fireEvent.click(screen.getAllByRole('button', { name: 'Back yard', exact: true }).at(-1));
  expect(totals()[2].value).toBe('20');
  fireEvent.change(within(totals()[2].parentElement).getAllByRole('combobox')[2], { target: { value: 'spot_treatment' } });
  expect(totals()[2].value).toBe('20');
  expect(screen.getAllByPlaceholderText('Gal')[0].value).toBe('25');
});

// Small doses keep the precision the record stores (Codex r1 P2).
it('a fractional tank dose keeps its precision', async () => {
  enableDefaults();
  const added = { id: 'manual-micro', name: 'Fixture micro dose', category: 'insecticide', default_unit: 'fl_oz/gal', default_rate: '0.03' };
  render(<CompletionPanel service={service} products={[...catalog, added]} onClose={() => {}} onSubmit={submit} />);
  await waitFor(() => expect(totals()).toHaveLength(2), { timeout: 5000 });
  fireEvent.change(screen.getByLabelText('Search products'), { target: { value: added.name } });
  fireEvent.click(screen.getByText(added.name));
  await waitFor(() => expect(totals()).toHaveLength(3));
  fireEvent.change(screen.getAllByPlaceholderText('Gal')[0], { target: { value: '0.5' } });
  await waitFor(() => expect(totals()[2].value).toBe('0.015'));
});

// A product added while one row sits on its own mix takes the TANK's volume,
// not the detached row's (pre-push audit P1).
it('a new product seeds from the tank owner, not a detached row', async () => {
  enableDefaults();
  const mk = (id, rate) => ({ id, name: `Fixture seed ${id}`, category: 'insecticide', default_unit: 'fl_oz/gal', default_rate: rate });
  const [a, b, c] = [mk('seed-a', '1'), mk('seed-b', '2'), mk('seed-c', '4')];
  render(<CompletionPanel service={service} products={[...catalog, a, b, c]} onClose={() => {}} onSubmit={submit} />);
  await waitFor(() => expect(totals()).toHaveLength(2), { timeout: 5000 });
  const add = async (product, expected) => {
    fireEvent.change(screen.getByLabelText('Search products'), { target: { value: product.name } });
    fireEvent.click(screen.getByText(product.name));
    await waitFor(() => expect(totals()).toHaveLength(expected));
  };
  await add(a, 3);
  await add(b, 4);
  const gal = () => screen.getAllByPlaceholderText('Gal');
  // B sets the tank; A then goes on its own mix and detaches.
  fireEvent.change(gal()[1], { target: { value: '25' } });
  await waitFor(() => expect(totals()[2].value).toBe('25'));
  fireEvent.change(gal()[0], { target: { value: '10' } });
  await waitFor(() => expect(totals()[2].value).toBe('10'));
  await add(c, 5);
  expect(gal()[2].value).toBe('25');
  expect(totals()[4].value).toBe('100');
});

// A tank dose comes from the tank, not the square footage: neither a typed
// product area nor a visit-area refresh may erase it (audit P1).
it('a tank total survives product-area and visit-area changes', async () => {
  enableDefaults();
  const added = { id: 'manual-taurus', name: 'Fixture termiticide', category: 'insecticide', default_unit: 'fl_oz/gal', default_rate: '0.8' };
  render(<CompletionPanel service={service} products={[...catalog, added]} onClose={() => {}} onSubmit={submit} />);
  await waitFor(() => expect(totals()).toHaveLength(2), { timeout: 5000 });
  fireEvent.change(screen.getByLabelText('Search products'), { target: { value: added.name } });
  fireEvent.click(screen.getByText(added.name));
  await waitFor(() => expect(totals()).toHaveLength(3));
  fireEvent.change(screen.getAllByPlaceholderText('Gal')[0], { target: { value: '25' } });
  await waitFor(() => expect(totals()[2].value).toBe('20'));
  const card = () => within(totals()[2].parentElement);
  fireEvent.change(card().getByPlaceholderText('Sq ft'), { target: { value: '1000' } });
  expect(totals()[2].value).toBe('20');
  fireEvent.change(screen.getByLabelText('Area for this visit (sq ft)'), { target: { value: '4000' } });
  await waitFor(() => expect(totals()[0].value).toBe('12'));
  expect(totals()[2].value).toBe('20');
});

// The governed path: a plan row whose suggested amount is unavailable, given
// an actual rate and gallons, keeps its dose through a plan refresh — the
// reconciliation used to blank every derived total the plan could not express
// (Codex r1 P1).
it('a governed plan row keeps its tank dose through a plan refresh', async () => {
  enableDefaults();
  mount();
  await waitFor(() => expect(totals()).toHaveLength(2));
  const card = () => within(totals()[0].parentElement);
  // The tech records what actually went out: a tank concentration.
  fireEvent.change(card().getAllByRole('combobox')[0], { target: { value: 'fl_oz/gal' } });
  fireEvent.change(card().getByPlaceholderText('Rate'), { target: { value: '0.8' } });
  fireEvent.change(screen.getAllByPlaceholderText('Gal')[0], { target: { value: '25' } });
  await waitFor(() => expect(totals()[0].value).toBe('20'));
  fireEvent.click(screen.getByRole('button', { name: 'Refresh plan' }));
  await waitFor(() => expect(totals()[1].value).toBe('10'));
  expect(totals()[0].value).toBe('20');
  expect(screen.getAllByPlaceholderText('Gal')[0].value).toBe('25');
  fireEvent.click(await screen.findByRole('button', { name: /complete & send recap/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0][1].products[0]).toMatchObject({ rate: '0.8', rateUnit: 'fl_oz/gal', totalAmount: 20, amountUnit: 'fl_oz' });
});

// Removing the tank's owner leaves its followers holding the same mix: the
// next product added joins that tank rather than asking again (Codex r2 P2).
it('the shared tank survives removing the row that owned it', async () => {
  enableDefaults();
  const mk = (id, rate) => ({ id, name: `Fixture heir ${id}`, category: 'insecticide', default_unit: 'fl_oz/gal', default_rate: rate });
  const [a, b, c] = [mk('heir-a', '1'), mk('heir-b', '2'), mk('heir-c', '4')];
  render(<CompletionPanel service={service} products={[...catalog, a, b, c]} onClose={() => {}} onSubmit={submit} />);
  await waitFor(() => expect(totals()).toHaveLength(2), { timeout: 5000 });
  const add = async (product, expected) => {
    fireEvent.change(screen.getByLabelText('Search products'), { target: { value: product.name } });
    fireEvent.click(screen.getByText(product.name));
    await waitFor(() => expect(totals()).toHaveLength(expected));
  };
  await add(a, 3);
  await add(b, 4);
  fireEvent.change(screen.getAllByPlaceholderText('Gal')[0], { target: { value: '25' } });
  await waitFor(() => expect(totals()[3].value).toBe('50'));
  // A owned the tank; remove it and B still holds the same 25-gallon mix.
  fireEvent.click(screen.getAllByRole('button', { name: 'Remove product' })[2]);
  await waitFor(() => expect(totals()).toHaveLength(3));
  expect(screen.getAllByPlaceholderText('Gal')[0].value).toBe('25');
  await add(c, 4);
  expect(screen.getAllByPlaceholderText('Gal')[1].value).toBe('25');
  expect(totals()[3].value).toBe('100');
});

// An owner that leaves per-gallon frees the slot just like removal does; the
// rows still on its mix keep the tank, so a detached row's next edit cannot
// propagate over them (pre-push audit P1).
it('the tank survives its owner changing rate unit, and a detached row still cannot claim it', async () => {
  enableDefaults();
  const mk = (id, rate) => ({ id, name: `Fixture unit ${id}`, category: 'insecticide', default_unit: 'fl_oz/gal', default_rate: rate });
  const [a, b, c] = [mk('unit-a', '1'), mk('unit-b', '2'), mk('unit-c', '4')];
  render(<CompletionPanel service={service} products={[...catalog, a, b, c]} onClose={() => {}} onSubmit={submit} />);
  await waitFor(() => expect(totals()).toHaveLength(2), { timeout: 5000 });
  let count = 2;
  for (const product of [a, b, c]) {
    fireEvent.change(screen.getByLabelText('Search products'), { target: { value: product.name } });
    fireEvent.click(screen.getByText(product.name));
    count += 1;
    await waitFor(() => expect(totals()).toHaveLength(count));
  }
  const gal = () => screen.getAllByPlaceholderText('Gal');
  fireEvent.change(gal()[0], { target: { value: '25' } });
  await waitFor(() => expect(totals()[4].value).toBe('100'));
  fireEvent.change(gal()[1], { target: { value: '10' } });
  await waitFor(() => expect(totals()[3].value).toBe('20'));
  // A owned the tank; take it off per-gallon and C keeps the 25-gallon mix.
  fireEvent.change(within(totals()[2].parentElement).getAllByRole('combobox')[0], { target: { value: 'fl_oz' } });
  await waitFor(() => expect(screen.getAllByPlaceholderText('Gal')).toHaveLength(2));
  fireEvent.change(screen.getAllByPlaceholderText('Gal')[0], { target: { value: '12' } });
  await waitFor(() => expect(totals()[3].value).toBe('24'));
  expect(screen.getAllByPlaceholderText('Gal')[1].value).toBe('25');
  expect(totals()[4].value).toBe('100');
});

// Converting a row into a per-gallon rate joins the mix already in the tank,
// and clearing the tank lets the next entry establish it again (Codex r3 P2).
it('a row converted to per-gallon joins the tank, and clearing the tank frees it', async () => {
  enableDefaults();
  const mk = (id, rate, unit) => ({ id, name: `Fixture join ${id}`, category: 'insecticide', ...(unit === 'gal' ? { default_unit: 'fl_oz/gal', default_rate: rate } : { rate_unit: 'fl_oz', default_rate_per_1000: rate }) });
  const [a, b] = [mk('join-a', '0.8', 'gal'), mk('join-b', '2')];
  render(<CompletionPanel service={service} products={[...catalog, a, b]} onClose={() => {}} onSubmit={submit} />);
  await waitFor(() => expect(totals()).toHaveLength(2), { timeout: 5000 });
  let count = 2;
  for (const product of [a, b]) {
    fireEvent.change(screen.getByLabelText('Search products'), { target: { value: product.name } });
    fireEvent.click(screen.getByText(product.name));
    count += 1;
    await waitFor(() => expect(totals()).toHaveLength(count));
  }
  fireEvent.change(screen.getAllByPlaceholderText('Gal')[0], { target: { value: '25' } });
  await waitFor(() => expect(totals()[2].value).toBe('20'));
  // B is a per-1k product; switching it to a tank concentration joins the mix.
  fireEvent.change(within(totals()[3].parentElement).getAllByRole('combobox')[0], { target: { value: 'fl_oz/gal' } });
  await waitFor(() => expect(screen.getAllByPlaceholderText('Gal')).toHaveLength(2));
  expect(screen.getAllByPlaceholderText('Gal')[1].value).toBe('25');
  expect(totals()[3].value).toBe('50');
  // Clearing the tank clears both doses and frees the owner slot, so an entry
  // on the other row establishes the tank again rather than detaching.
  fireEvent.change(screen.getAllByPlaceholderText('Gal')[0], { target: { value: '' } });
  await waitFor(() => expect(totals()[2].value).toBe(''));
  expect(totals()[3].value).toBe('');
  fireEvent.change(screen.getAllByPlaceholderText('Gal')[1], { target: { value: '10' } });
  await waitFor(() => expect(totals()[3].value).toBe('20'));
  expect(screen.getAllByPlaceholderText('Gal')[0].value).toBe('10');
  expect(totals()[2].value).toBe('8');
});

// The recurring-pest default mix seeds house totals marked manual so a rate or
// area edit cannot recompute them. Stating the carrier volume is the tech
// saying what actually went out, so the seed gives way (Codex r5 P1).
it('gallons replace a seeded pest-mix total', async () => {
  const pest = { ...service, serviceType: 'Quarterly Pest Control', completionProfile: { serviceKey: 'pest', requiresProducts: true }, waveguardTier: null };
  // The house mix's exact surfactant identity (owner ruling 2026-09-26,
  // lib/pest-default-mix — supersedes the generic 2026-08-29 placeholder).
  const surfactant = { id: 'mix-surf', name: 'LESCO 90/10 Nonionic Surfactant', category: 'adjuvant', default_unit: 'fl_oz/gal', default_rate: '0.5' };
  render(<CompletionPanel service={pest} products={[surfactant]} onClose={() => {}} onSubmit={submit} />);
  // Seeded at the house total of 0.125, with a per-gallon rate.
  await waitFor(() => expect(totals()).toHaveLength(1));
  expect(totals()[0].value).toBe('0.125');
  fireEvent.change(screen.getAllByPlaceholderText('Gal')[0], { target: { value: '10' } });
  await waitFor(() => expect(totals()[0].value).toBe('5'));
  // Derived from here on: a correction tracks rather than sticking at 5.
  fireEvent.change(screen.getAllByPlaceholderText('Gal')[0], { target: { value: '20' } });
  await waitFor(() => expect(totals()[0].value).toBe('10'));
});

it('a rate unit moving off per-gallon does not strand the tank total', async () => {
  enableDefaults();
  const added = { id: 'manual-taurus', name: 'Fixture termiticide', category: 'insecticide', default_unit: 'fl_oz/gal', default_rate: '0.8' };
  render(<CompletionPanel service={service} products={[...catalog, added]} onClose={() => {}} onSubmit={submit} />);
  await waitFor(() => expect(totals()).toHaveLength(2), { timeout: 5000 });
  fireEvent.change(screen.getByLabelText('Search products'), { target: { value: added.name } });
  fireEvent.click(screen.getByText(added.name));
  await waitFor(() => expect(totals()).toHaveLength(3));
  fireEvent.change(screen.getAllByPlaceholderText('Gal')[0], { target: { value: '25' } });
  await waitFor(() => expect(totals()[2].value).toBe('20'));
  // 20 fl oz of tank mix is not 0.8 fl oz per 1,000 sq ft of anything.
  fireEvent.change(within(totals()[2].parentElement).getAllByRole('combobox')[0], { target: { value: 'fl_oz' } });
  expect(totals()[2].value).toBe('4');
  expect(screen.queryAllByPlaceholderText('Gal')).toHaveLength(0);
  // Back again: the old tank volume is gone, so nothing re-drives a
  // quantity from a stale 25 gallons (pre-push audit P1).
  fireEvent.change(within(totals()[2].parentElement).getAllByRole('combobox')[0], { target: { value: 'fl_oz/gal' } });
  expect(screen.getAllByPlaceholderText('Gal')[0].value).toBe('');
  expect(totals()[2].value).toBe('');
});

it('a withdrawn suggestion requires actual units and method instead of displaying hidden fallbacks', async () => {
  enableDefaults();
  mount();
  await waitFor(() => expect(totals()).toHaveLength(2));
  fireEvent.change(screen.getAllByPlaceholderText('Sq ft')[0], { target: { value: '1000' } });
  withdrawDefaults = true;
  fireEvent.click(screen.getByRole('button', { name: 'Refresh plan' }));
  await waitFor(() => expect(totals()).toHaveLength(1));
  const selects = within(totals()[0].parentElement).getAllByRole('combobox');
  expect(selects.slice(0, 3).map(select => select.value)).toEqual(['', '', '']);
  expect(screen.getByPlaceholderText('Rate').value).toBe('');
  fireEvent.change(totals()[0], { target: { value: '3' } });
  expect(screen.getByRole('button', { name: /Product Actuals Required/ }).disabled).toBe(true);
  fireEvent.change(selects[1], { target: { value: 'fl_oz' } });
  expect(screen.getByRole('button', { name: /Product Actuals Required/ }).disabled).toBe(true);
  fireEvent.change(selects[2], { target: { value: 'broadcast_spray' } });
  expect(screen.getByPlaceholderText('Sq ft').value).toBe('1000');
  fireEvent.click(screen.getByRole('button', { name: /complete & send recap/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0][1].products[0]).toMatchObject({ rate: '', totalAmount: '3', amountUnit: 'fl_oz', applicationMethod: 'broadcast_spray', areaValue: '1000' });
});


it.each([false, true])('method changes clear suggested rates and preserve manually entered rates: manual=%s', async (manual) => {
  enableDefaults();
  mount();
  await waitFor(() => expect(totals()).toHaveLength(2));
  const rate = screen.getAllByPlaceholderText('Rate')[0];
  const selects = within(totals()[0].parentElement).getAllByRole('combobox');
  if (manual) fireEvent.change(rate, { target: { value: '2' } });
  fireEvent.change(selects[2], { target: { value: 'spot_treatment' } });
  expect(rate.value).toBe(manual ? '2' : '');
  expect(selects[0].value).toBe(manual ? 'fl_oz' : '');
  fireEvent.change(within(totals()[0].parentElement).getByPlaceholderText('Treated sq ft'), { target: { value: '1000' } });
  fireEvent.change(totals()[0], { target: { value: '3' } });
  fireEvent.click(screen.getByRole('button', { name: 'Refresh plan' }));
  await waitFor(() => expect(totals()[1].value).toBe('10'));
  expect(rate.value).toBe(manual ? '2' : '');
  fireEvent.click(screen.getByRole('button', { name: /complete & send recap/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0][1].products[0]).toMatchObject({ rate: manual ? '2' : '', rateUnit: manual ? 'fl_oz' : '', totalAmount: '3', applicationMethod: 'spot_treatment' });
});


it.each([false, true])('failed visit-area refresh preserves only measured product area: measured=%s', async measured => {
  enableDefaults();
  mount();
  await waitFor(() => expect(totals()).toHaveLength(2));
  const card = within(totals()[0].parentElement);
  if (measured) fireEvent.change(card.getByPlaceholderText('Sq ft'), { target: { value: '1000' } });
  fireEvent.change(totals()[0], { target: { value: '7' } });
  failPlan = true;
  fireEvent.change(screen.getByLabelText('Area for this visit (sq ft)'), { target: { value: '4000' } });
  await screen.findByText('Plan could not be refreshed. Enter actual amounts or retry.');
  expect(card.getByPlaceholderText('Sq ft').value).toBe(measured ? '1000' : '');
  expect(totals()[0].value).toBe('7');
  expect(card.getByPlaceholderText('Rate').value).toBe('');
  expect(within(totals()[1].parentElement).getByPlaceholderText('Sq ft').value).toBe('');
  expect(screen.getByRole('button', {name: /Product Actuals Required/}).disabled).toBe(true);
});

it('a plan refresh that changes the products drops an untouched generated report', async () => {
  enableDefaults();
  mount();
  await waitFor(() => expect(totals()).toHaveLength(2));
  const notes = screen.getByPlaceholderText(/Notes about this service/);
  fireEvent.change(notes, { target: { value: 'Hand notes before generating.' } });
  fireEvent.click(screen.getAllByRole('button', { name: /generate ai/i })[0]);
  await waitFor(() => expect(notes.value).toContain('Applied the old products.'));
  const generated = JSON.parse(fetch.mock.calls.find(([url]) => url.includes('generate-report'))[1].body);
  expect(generated.products[0]).toMatchObject({ applicationMethod: 'broadcast_spray', applicationArea: 'Front yard, Back yard, Side yards', areaUnit: 'sqft' });
  expect(String(generated.products[0].areaValue)).toBe('5000');
  withdrawDefaults = true;
  fireEvent.click(screen.getByRole('button', { name: 'Refresh plan' }));
  await waitFor(() => expect(screen.queryByText('Updating plan suggestions…')).toBeNull());
  await waitFor(() => expect(screen.queryAllByPlaceholderText('Total')).toHaveLength(0));
  expect(notes.value).not.toContain('Applied the old products.');
  expect(notes.value).toContain('Hand notes before generating.');
});

it('an "Additional work" protocol option is built from the catalog product, not its bare id/name', async () => {
  enableDefaults();
  const optional = { id: 'test-hydretain', name: 'Hydretain', category: 'adjuvant', rate_unit: 'fl_oz', default_rate_per_1000: 6 };
  optionalOptions = [optional];
  render(<CompletionPanel service={service} products={[...catalog, optional]} onClose={() => {}} onSubmit={submit} />);
  await waitFor(() => expect(totals()).toHaveLength(2));
  fireEvent.change(screen.getByText('Add protocol action...').parentElement, { target: { value: `lawn-plan-${optional.id}` } });
  await waitFor(() => expect(totals()).toHaveLength(3));
  const selects = within(totals()[2].parentElement).getAllByRole('combobox');
  // Rate unit, amount unit and method come from the catalog row (Codex r6 P1:
  // a bare { id, name } read Hydretain's fl_oz as oz and broke the inventory
  // conversion). An optional row is added by hand, so its catalog per-1k rate
  // and the derived total prefill like any other manual add (owner
  // 2026-09-11); the quantity stays the tech's actual to confirm or edit.
  expect(selects.slice(0, 3).map((select) => select.value)).toEqual(['fl_oz', 'fl_oz', 'broadcast_spray']);
  expect(screen.getAllByPlaceholderText('Rate')[2].value).toBe('6');
  expect(totals()[2].value).toBe('30');
});

it.each([[true], [false]])('the test-patch line shows beside the Additional work selector only when the mix carries the note (note: %s)', async (withNote) => {
  enableDefaults();
  const note = { key: 'testPatchFirst', severity: 'required', text: 'Test patch first: spray a 3 x 3 ft patch and watch it for 3 to 4 weeks before the full spot.' };
  const mix = ['rec', 'fus', 'nis'].map((id) => ({ id: `test-${id}`, name: `Mix ${id}`, category: 'herbicide', rate_unit: 'fl_oz', default_rate_per_1000: 1, applicationMethod: 'spot_treatment', group: 'bermuda_removal', ...(withNote ? { gateNotes: [note] } : {}) }));
  optionalOptions = mix;
  render(<CompletionPanel service={service} products={[...catalog, ...mix.map(({ applicationMethod, group, gateNotes, ...row }) => row)]} onClose={() => {}} onSubmit={submit} />);
  await waitFor(() => expect(totals()).toHaveLength(2));
  await screen.findByRole('option', { name: 'Mix rec' });
  const line = 'Test patch first: spray a 3x3 ft patch and watch 3–4 weeks before the full spot';
  if (withNote) expect(screen.getByText(line)).toBeTruthy();
  else expect(screen.queryByText(line)).toBeNull();
});

it('the spray conditions of the bermuda removal mix show once each beside the selector, however many products carry them', async () => {
  enableDefaults();
  const notes = [
    { key: 'activelyGrowingOnly', severity: 'required', text: 'Spray only when the bermuda is actively growing.' },
    { key: 'morningUnderF', severity: 'required', text: 'Spray in the morning, with the temperature under 85°F.' },
    { key: 'noRainOrIrrigationHours', severity: 'note', text: 'No rain or irrigation for 3 hours after the spray.' },
    { key: 'noMowDaysBeforeAfter', severity: 'note', text: 'Do not mow for 2 days before or after the spray.' },
    { key: 'skipCelsiusInBermudaArea', severity: 'note', text: 'Skip the Celsius weed spot in the bermuda area today.' },
    { key: 'zoysia2eeOnHand', severity: 'required', text: 'Zoysia: this mix is a Syngenta FIFRA 2(ee) recommendation (2023-03-28), not the printed label — keep the 2(ee) on hand when applying.' },
  ];
  const mix = ['rec', 'fus', 'nis'].map((id) => ({ id: `test-${id}`, name: `Mix ${id}`, category: 'herbicide', rate_unit: 'fl_oz', default_rate_per_1000: 1, applicationMethod: 'spot_treatment', group: 'bermuda_removal', gateNotes: notes }));
  optionalOptions = mix;
  render(<CompletionPanel service={service} products={[...catalog, ...mix.map(({ applicationMethod, group, gateNotes, ...row }) => row)]} onClose={() => {}} onSubmit={submit} />);
  await waitFor(() => expect(totals()).toHaveLength(2));
  await screen.findByRole('option', { name: 'Mix rec' });
  for (const { text } of notes) expect(screen.getAllByText(text)).toHaveLength(1);
});

it('selecting the bermuda removal group gives three spot rows with no suggested rate, area or amount', async () => {
  enableDefaults();
  const mix = ['rec', 'fus', 'nis'].map((id) => ({ id: `test-${id}`, name: `Mix ${id}`, category: 'herbicide', rate_unit: 'fl_oz', default_rate_per_1000: 1, applicationMethod: 'spot_treatment', applicationMode: 'spot', prefillAmount: false, group: 'bermuda_removal' }));
  optionalOptions = mix;
  render(<CompletionPanel service={service} products={[...catalog, ...mix.map(({ applicationMethod, applicationMode, prefillAmount, group, ...row }) => row)]} onClose={() => {}} onSubmit={submit} />);
  await waitFor(() => expect(totals()).toHaveLength(2));
  fireEvent.change(screen.getByText('Add protocol action...').parentElement, { target: { value: 'lawn-plan-test-rec' } });
  await waitFor(() => expect(totals()).toHaveLength(5));
  for (const total of totals().slice(2)) expect(total.value).toBe('');
  // The catalog rate (1 per 1,000) is not suggested either: the Rate box is empty, as is the area.
  for (const rate of screen.getAllByPlaceholderText('Rate').slice(2)) expect(rate.value).toBe('');
});

it('the /completion-actions fallback records every bermuda action as spot work, the surfactant included', async () => {
  // Defaults off: the actions come from /completion-actions. A fertilizer-category product
  // would default to a broadcast method; the action's spot mode overrides it.
  const mix = ['rec', 'fus', 'nis'].map((id) => ({ id: `fallback-${id}`, name: `Fallback ${id}`, category: 'fertilizer', rate_unit: 'fl_oz', default_rate_per_1000: 1 }));
  completionActions = {
    programKey: 'lawn', visit: { visit: 6, month: 'Jun' },
    actions: mix.map((product) => ({
      id: `fallback-action-${product.id}`, label: product.name, note: product.name, raw: product.name, scope: 'exterior', treatmentApplied: true,
      product: { id: product.id, name: product.name }, group: 'bermuda_removal', bermudaStep: true, applicationMode: 'spot', prefillAmount: false,
    })),
  };
  render(<CompletionPanel service={service} products={[...catalog, ...mix]} onClose={() => {}} onSubmit={submit} />);
  await screen.findByRole('option', { name: 'Fallback nis' });
  fireEvent.change(screen.getByText('Add protocol action...').parentElement, { target: { value: 'fallback-action-fallback-nis' } });
  await waitFor(() => expect(screen.getAllByPlaceholderText('Total').length).toBeGreaterThanOrEqual(3));
  // Each of the three rows (the surfactant too) is a spot row: the method select reads spot.
  const rows = screen.getAllByPlaceholderText('Total').slice(-3);
  expect(screen.getAllByPlaceholderText('Total')).toHaveLength(4);
  for (const total of rows) {
    expect(within(total.parentElement).getAllByRole('combobox')[2].value).toBe('spot_treatment');
    expect(total.value).toBe('');
  }
  // Each group row shows the treated-area box on this path too (the server refuses a step spray with no
  // area or rate), and typing into it keeps the row's spot shape with a sq ft unit.
  const areas = screen.getAllByPlaceholderText('Treated sq ft');
  expect(areas).toHaveLength(3);
  fireEvent.change(areas[0], { target: { value: '5000' } });
  expect(screen.getAllByPlaceholderText('Treated sq ft')[0].value).toBe('5000');
});

it('the /completion-actions warnings show in the drawer, so the reason the bermuda mix is not offered is visible', async () => {
  const reason = 'Bermuda removal is not offered on this visit: Recognition, Fusilade II and the surfactant go together, and one of them is blocked or has no planned row.';
  const excluded = 'Bermuda removal is off for this lawn: the St. Augustine cultivar on file (ProVista, Captiva or Seville) is not eligible.';
  completionActions = {
    programKey: 'lawn', visit: { visit: 6, month: 'Jun' },
    actions: [{ id: 'warn-action', label: 'Warn product', note: 'Warn product', raw: 'Warn product', scope: 'exterior', treatmentApplied: true, product: { id: 'warn-product', name: 'Warn product' } }],
    // A repeated message shows once.
    warnings: [{ code: 'lawn_bermuda_step_unavailable', severity: 'warning', message: reason }, { code: 'lawn_bermuda_cultivar_excluded', severity: 'warning', message: excluded }, { code: 'lawn_bermuda_step_unavailable', severity: 'warning', message: reason }],
  };
  render(<CompletionPanel service={service} products={[...catalog, { id: 'warn-product', name: 'Warn product', category: 'herbicide', rate_unit: 'fl_oz', default_rate_per_1000: 1 }]} onClose={() => {}} onSubmit={submit} />);
  await screen.findByRole('option', { name: 'Warn product' });
  expect(screen.getAllByText(reason)).toHaveLength(1);
  expect(screen.getAllByText(excluded)).toHaveLength(1);
});

it('with the appointment plan in use, the plan\'s bermuda warnings show beside the Additional work selector (other plan warnings do not)', async () => {
  enableDefaults();
  const reason = 'Bermuda removal is not offered on this visit: Recognition, Fusilade II and the surfactant go together, and one of them is blocked or has no planned row.';
  planWarnings = [
    { code: 'lawn_bermuda_step_unavailable', severity: 'warning', message: reason },
    { code: 'lawn_bermuda_limit_warning', severity: 'warning', message: 'Recognition: cumulative 0.150 oz/1000sf/year approaching/exceeding max 0.1437.' },
    { code: 'lawn_v13_limit_warning', severity: 'warning', message: 'An unrelated plan warning that stays out of this line.' },
  ];
  mount();
  await waitFor(() => expect(totals()).toHaveLength(2));
  expect(await screen.findByText(reason)).toBeTruthy();
  expect(screen.getByText(/cumulative 0\.150/)).toBeTruthy();
  expect(screen.queryByText(/unrelated plan warning/)).toBeNull();
  // The actions list is not fetched on this path: the line came from the plan.
  expect(fetch.mock.calls.some(([url]) => /completion-actions/.test(url))).toBe(false);
});

it('no warnings, no warning lines beside the Additional work selector', async () => {
  completionActions = {
    programKey: 'lawn', visit: { visit: 6, month: 'Jun' },
    actions: [{ id: 'quiet-action', label: 'Quiet product', note: 'Quiet product', raw: 'Quiet product', scope: 'exterior', treatmentApplied: true, product: { id: 'quiet-product', name: 'Quiet product' } }],
  };
  render(<CompletionPanel service={service} products={[...catalog, { id: 'quiet-product', name: 'Quiet product', category: 'herbicide', rate_unit: 'fl_oz', default_rate_per_1000: 1 }]} onClose={() => {}} onSubmit={submit} />);
  await screen.findByRole('option', { name: 'Quiet product' });
  expect(screen.queryByText(/Bermuda removal is/)).toBeNull();
});

it('a St. Augustine mix (no 2(ee) note on its lines) shows no 2(ee) line', async () => {
  enableDefaults();
  const mix = ['rec', 'fus', 'nis'].map((id) => ({ id: `test-${id}`, name: `Mix ${id}`, category: 'herbicide', rate_unit: 'fl_oz', default_rate_per_1000: 1, applicationMethod: 'spot_treatment', group: 'bermuda_removal', gateNotes: [{ key: 'activelyGrowingOnly', severity: 'required', text: 'Spray only when the bermuda is actively growing.' }] }));
  optionalOptions = mix;
  render(<CompletionPanel service={service} products={[...catalog, ...mix.map(({ applicationMethod, group, gateNotes, ...row }) => row)]} onClose={() => {}} onSubmit={submit} />);
  await waitFor(() => expect(totals()).toHaveLength(2));
  await screen.findByText('Spray only when the bermuda is actively growing.');
  expect(screen.queryByText(/2\(ee\)/)).toBeNull();
});

it.each([[false], [true]])('a group member added by hand BEFORE the group is applied takes the group\'s spot shape: spot method, empty rate and area and no derived total; a typed total is kept (typed: %s)', async (typed) => {
  enableDefaults();
  const mix = ['rec', 'fus', 'nis'].map((id) => ({ id: `test-${id}`, name: `Mix ${id}`, category: 'adjuvant', rate_unit: 'fl_oz', default_rate_per_1000: 1, applicationMethod: 'spot_treatment', applicationMode: 'spot', prefillAmount: false, group: 'bermuda_removal' }));
  optionalOptions = mix;
  render(<CompletionPanel service={service} products={[...catalog, ...mix.map(({ applicationMethod, applicationMode, prefillAmount, group, ...row }) => row)]} onClose={() => {}} onSubmit={submit} />);
  await waitFor(() => expect(totals()).toHaveLength(2));
  // Recognition first, by the product search: a broadcast-style row with the catalog rate and a derived total.
  fireEvent.change(screen.getByLabelText('Search products'), { target: { value: 'Mix rec' } });
  fireEvent.click(screen.getByText('Mix rec', { selector: 'button, div, span, li' }));
  await waitFor(() => expect(totals()).toHaveLength(3));
  expect(totals()[2].value).not.toBe('');
  expect(within(totals()[2].parentElement).getAllByRole('combobox')[2].value).not.toBe('spot_treatment');
  if (typed) fireEvent.change(totals()[2], { target: { value: '7' } });
  // Then the group: no row is added twice, and Recognition's row is now the grouped spot shape.
  fireEvent.change(screen.getByText('Add protocol action...').parentElement, { target: { value: 'lawn-plan-test-fus' } });
  await waitFor(() => expect(totals()).toHaveLength(5));
  const recRow = totals()[2];
  expect(recRow.value).toBe(typed ? '7' : '');
  expect(within(recRow.parentElement).getAllByRole('combobox')[2].value).toBe('spot_treatment');
  // The catalog rate is cleared either way; only a typed total stays.
  expect(screen.getAllByPlaceholderText('Rate')[2].value).toBe('');
});

it('a restored group row comes off with its whole group before any protocol action has loaded (the row\'s own persisted group)', async () => {
  enableDefaults();
  const mix = ['rec', 'fus', 'nis'].map((id) => ({ id: `test-${id}`, name: `Mix ${id}`, category: 'herbicide', rate_unit: 'fl_oz', default_rate_per_1000: 1, applicationMethod: 'spot_treatment', applicationMode: 'spot', prefillAmount: false, group: 'bermuda_removal' }));
  optionalOptions = mix;
  const catalogRows = [...catalog, ...mix.map(({ applicationMethod, applicationMode, prefillAmount, group, ...row }) => row)];
  const view = render(<CompletionPanel service={service} products={catalogRows} onClose={() => {}} onSubmit={submit} />);
  await waitFor(() => expect(totals()).toHaveLength(2));
  fireEvent.change(screen.getByText('Add protocol action...').parentElement, { target: { value: 'lawn-plan-test-fus' } });
  await waitFor(() => expect(totals()).toHaveLength(5));
  // The draft persists each row's group.
  await waitFor(() => expect(JSON.parse(localStorage.getItem(`waves_completion_draft_${service.id}`)).selectedProducts.filter((p) => p.group === 'bermuda_removal')).toHaveLength(3));
  view.unmount();
  // Reopen with the actions list not available: the restored rows are all there is.
  optionalOptions = [];
  failActions = true;
  render(<CompletionPanel service={service} products={catalogRows} onClose={() => {}} onSubmit={submit} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  await waitFor(() => expect(totals()).toHaveLength(5));
  expect(screen.queryByRole('option', { name: 'Mix rec' })).toBeNull();
  // Removing ONE restored group row removes the other two and the group's labels.
  fireEvent.click(screen.getAllByRole('button', { name: /remove/i }).at(-1));
  await waitFor(() => expect(totals()).toHaveLength(2));
  expect(screen.getByPlaceholderText(/Notes about this service/).value).not.toMatch(/Mix (rec|fus|nis)/);
});

it('the bermuda removal mix options go on together and come off together', async () => {
  enableDefaults();
  const mix = ['rec', 'fus', 'nis'].map((id) => ({ id: `test-${id}`, name: `Mix ${id}`, category: 'herbicide', rate_unit: 'fl_oz', default_rate_per_1000: 1, applicationMethod: 'spot_treatment', group: 'bermuda_removal' }));
  optionalOptions = mix;
  render(<CompletionPanel service={service} products={[...catalog, ...mix.map(({ applicationMethod, group, ...row }) => row)]} onClose={() => {}} onSubmit={submit} />);
  await waitFor(() => expect(totals()).toHaveLength(2));
  const notes = screen.getByPlaceholderText(/Notes about this service/);
  // Picking ONE option adds all three rows, and the three labels with their note lines.
  fireEvent.change(screen.getByText('Add protocol action...').parentElement, { target: { value: 'lawn-plan-test-fus' } });
  await waitFor(() => expect(totals()).toHaveLength(5));
  for (const { name } of mix) expect(notes.value).toContain(`[Protocol] ${name}`);
  // Removing ONE row removes all three rows AND the three labels, scopes and note lines.
  fireEvent.click(screen.getAllByRole('button', { name: /remove/i }).at(-1));
  await waitFor(() => expect(totals()).toHaveLength(2));
  expect(notes.value).not.toMatch(/\[Protocol(?: optional)?\]/);
  for (const { name } of mix) expect(notes.value).not.toContain(name);
  // Nothing of the mix is left in what the completion submits.
  fireEvent.click(screen.getByRole('button', { name: /complete & send recap/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  const body = submit.mock.calls[0][1];
  for (const { name } of mix) {
    expect((body.protocolActionsCompleted || []).includes(name)).toBe(false);
    expect(String(body.technicianNotes || '')).not.toContain(name);
    expect(JSON.stringify(body.actionScopes || body.protocolActionScopes || {})).not.toContain(name);
  }
  expect((body.products || []).map((p) => p.productId)).not.toEqual(expect.arrayContaining(mix.map((m) => m.id)));
});

it('removing one bermuda removal pill after an AI draft removes all three labels and all three products', async () => {
  enableDefaults();
  const mix = ['rec', 'fus', 'nis'].map((id) => ({ id: `test-${id}`, name: `Mix ${id}`, category: 'herbicide', rate_unit: 'fl_oz', default_rate_per_1000: 1, applicationMethod: 'spot_treatment', group: 'bermuda_removal' }));
  optionalOptions = mix;
  render(<CompletionPanel service={service} products={[...catalog, ...mix.map(({ applicationMethod, group, ...row }) => row)]} onClose={() => {}} onSubmit={submit} />);
  await waitFor(() => expect(totals()).toHaveLength(2));
  fireEvent.change(screen.getByText('Add protocol action...').parentElement, { target: { value: 'lawn-plan-test-fus' } });
  await waitFor(() => expect(totals()).toHaveLength(5));
  fireEvent.click(screen.getAllByRole('button', { name: /generate ai/i })[0]);
  const notes = screen.getByPlaceholderText(/Notes about this service/);
  await waitFor(() => expect(notes.value).toContain('WHAT WE DID'));
  // One pill per label; the x on ONE of them takes the whole mix.
  for (const { name } of mix) await screen.findByRole('button', { name: `Remove protocol item: ${name}` });
  fireEvent.click(screen.getByRole('button', { name: 'Remove protocol item: Mix fus' }));
  await waitFor(() => expect(totals()).toHaveLength(2));
  for (const { name } of mix) expect(screen.queryByRole('button', { name: `Remove protocol item: ${name}` })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /complete & send recap/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  const body = submit.mock.calls[0][1];
  for (const { name } of mix) expect((body.protocolActionsCompleted || []).includes(name)).toBe(false);
  expect((body.products || []).map((p) => p.productId)).not.toEqual(expect.arrayContaining(mix.map((m) => m.id)));
});

it.each([
  ['broadcast_spray', 'broadcast_spray'],
  [undefined, 'spot_treatment'],
])('an added herbicide records the protocol row\'s application mode (%s → %s), not the catalog category\'s spot default', async (applicationMethod, expected) => {
  enableDefaults();
  const optional = { id: 'test-speedzone', name: 'SpeedZone', category: 'herbicide', rate_unit: 'fl_oz', default_rate_per_1000: 1.5, applicationMethod };
  optionalOptions = [optional];
  const { applicationMethod: _mode, ...catalogRow } = optional;
  render(<CompletionPanel service={service} products={[...catalog, catalogRow]} onClose={() => {}} onSubmit={submit} />);
  await waitFor(() => expect(totals()).toHaveLength(2));
  fireEvent.change(screen.getByText('Add protocol action...').parentElement, { target: { value: `lawn-plan-${optional.id}` } });
  await waitFor(() => expect(totals()).toHaveLength(3));
  const selects = within(totals()[2].parentElement).getAllByRole('combobox');
  // The option's mode governs the row (Codex r7 P1): SpeedZone is a broadcast
  // herbicide in its window while the catalog category alone reads it as spot
  // work. Without a mode on the option the catalog default still applies.
  expect(selects[2].value).toBe(expected);
  // Broadcast derives the label total over the visit area; spot work has no
  // area to derive against, so the tech enters the actual.
  expect(totals()[2].value).toBe(expected === 'broadcast_spray' ? '7.5' : '');
});

it('changing only the amount unit withdraws a plan-suggested total: blank through a refresh and a rate edit, and a typed total keeps its number under the chosen unit', async () => {
  enableDefaults();
  mount();
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['15', '10']));
  const unitOf = (index) => within(totals()[index].parentElement).getAllByRole('combobox')[1];
  fireEvent.change(unitOf(0), { target: { value: 'gal' } });
  // The suggestion was 15 fl oz; 15 gal must never stand (Codex r8 P1).
  expect(totals()[0].value).toBe('');
  expect(unitOf(0).value).toBe('gal');
  fireEvent.change(screen.getByLabelText('Area for this visit (sq ft)'), { target: { value: '4000' } });
  await waitFor(() => expect(totals()[1].value).toBe('8'));
  expect(totals()[0].value).toBe('');
  expect(unitOf(0).value).toBe('gal');
  // The untouched product area still follows the visit (Codex r9 P1): a unit
  // choice alone does not freeze the row's rate or treated area.
  expect(screen.getAllByPlaceholderText('Sq ft')[0].value).toBe('4000');
  // A rate edit derives the total in the RATE's unit — not under the tech's gallons.
  fireEvent.change(screen.getAllByPlaceholderText('Rate')[0], { target: { value: '4' } });
  expect(totals()[0].value).toBe('');
  expect(screen.getByRole('button', { name: /Product Actuals Required/ }).disabled).toBe(true);
  fireEvent.change(totals()[0], { target: { value: '2' } });
  fireEvent.click(screen.getByRole('button', { name: /complete & send recap/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0][1].products[0]).toMatchObject({ productId: 'test-k', totalAmount: '2', amountUnit: 'gal', rate: '4' });
});

it('a draft restored during a plan outage withdraws the suggestions saved under the earlier plan', async () => {
  enableDefaults();
  const view = mount();
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['15', '10']));
  fireEvent.change(totals()[0], { target: { value: '9' } });
  await waitFor(() => expect(JSON.parse(localStorage.getItem(`waves_completion_draft_${service.id}`)).selectedProducts[0].totalAmount).toBe('9'));
  view.unmount();
  failPlan = true;
  mount();
  await screen.findByText('Lawn plan unavailable.');
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  // The entered 9 survives; the saved 10 was a suggestion the failed plan can
  // no longer stand behind (Codex r8 P1).
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['9', '']));
  expect(screen.getByRole('button', { name: /Product Actuals Required/ }).disabled).toBe(true);
  // The saved application mode was that plan's suggestion too: the tech must
  // confirm it even after entering the amount and area (Codex r12 P1).
  const methodOf = (index) => within(totals()[index].parentElement).getAllByRole('combobox')[2];
  expect(totals().map((_, index) => methodOf(index).value)).toEqual(['', '']);
  expect(screen.queryAllByPlaceholderText('Sq ft')).toHaveLength(0);
  failPlan = false;
  fireEvent.click(screen.getByRole('button', { name: 'Retry plan' }));
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['9', '10']));
  expect(totals().map((_, index) => methodOf(index).value)).toEqual(['broadcast_spray', 'broadcast_spray']);
});

it('a governed draft restored before a delayed initial plan failure withdraws its saved application mode when that request fails', async () => {
  enableDefaults();
  const view = mount();
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['15', '10']));
  fireEvent.change(totals()[0], { target: { value: '9' } });
  await waitFor(() => expect(JSON.parse(localStorage.getItem(`waves_completion_draft_${service.id}`)).selectedProducts[0].totalAmount).toBe('9'));
  view.unmount();
  delayPlan = true;
  mount();
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['9', '10']));
  await waitFor(() => expect(planResolvers).toHaveLength(1));
  // The request this restore raced was the visit's first: its failure leaves
  // the saved method unverified exactly as a restore after the failure would
  // (pre-push audit P1 on Codex r12).
  failPlan = true;
  await act(async () => { planResolvers[0](); });
  await screen.findByText('Lawn plan unavailable.');
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['9', '']));
  expect(totals().map(input => within(input.parentElement).getAllByRole('combobox')[2].value)).toEqual(['', '']);
  expect(screen.getByRole('button', { name: /Product Actuals Required/ }).disabled).toBe(true);
});

it('a cold feature-flag cache defers the first plan request: no ungoverned legacy rows are seeded before the flag is known', async () => {
  enableDefaults();
  delayFlags = true;
  refetchFlags();
  mount();
  await waitFor(() => expect(flagResolvers).toHaveLength(1));
  await waitFor(() => expect(fetch.mock.calls.some(([url]) => String(url).includes('turf-profile'))).toBe(true));
  // The member visit would otherwise fetch the plan without completion
  // defaults and seed legacy rows when the flag flipped (Codex r13 P1).
  expect(fetch.mock.calls.some(([url]) => String(url).includes('treatment-plans'))).toBe(false);
  expect(screen.queryAllByPlaceholderText('Total')).toHaveLength(0);
  await act(async () => { flagResolvers[0](); });
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['15', '10']));
  // Governed rows: the visit-area refresh scales them and the protocol method is on.
  fireEvent.change(screen.getByLabelText('Area for this visit (sq ft)'), { target: { value: '4000' } });
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['12', '8']));
  expect(within(totals()[0].parentElement).getAllByRole('combobox')[2].value).toBe('broadcast_spray');
});

it('a governed draft restored under an initial plan outage still submits its removed defaults as skipped products, named from the catalog', async () => {
  enableDefaults();
  const view = mount();
  await waitFor(() => expect(totals()).toHaveLength(2));
  fireEvent.click(screen.getAllByRole('button', { name: 'Remove product' })[0]);
  await waitFor(() => expect(JSON.parse(localStorage.getItem(`waves_completion_draft_${service.id}`)).lawnRemovedDefaultIds).toEqual([products[0].id]));
  view.unmount();
  failPlan = true;
  mount();
  await screen.findByText('Lawn plan unavailable.');
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  await waitFor(() => expect(totals()).toHaveLength(1));
  const card = within(totals()[0].parentElement);
  fireEvent.change(card.getAllByRole('combobox')[2], { target: { value: 'broadcast_spray' } });
  fireEvent.change(card.getAllByRole('combobox')[1], { target: { value: 'fl_oz' } });
  fireEvent.change(card.getByPlaceholderText('Sq ft'), { target: { value: '1000' } });
  fireEvent.change(totals()[0], { target: { value: '2' } });
  fireEvent.click(screen.getByRole('button', { name: /complete & send recap/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  // No plan loaded, yet the removed default reaches the server's unlisted-skip audit (Codex #4113 P2).
  expect(submit.mock.calls[0][1].lawnProtocolCompletion.skippedProducts).toEqual([{ productId: products[0].id, productName: products[0].name }]);
});

it('a governed draft restored under a plan outage keeps its removed defaults through the next autosave, and a second restore still submits them', async () => {
  enableDefaults();
  const view = mount();
  await waitFor(() => expect(totals()).toHaveLength(2));
  fireEvent.click(screen.getAllByRole('button', { name: 'Remove product' })[0]);
  const key = `waves_completion_draft_${service.id}`;
  await waitFor(() => expect(JSON.parse(localStorage.getItem(key)).lawnRemovedDefaultIds).toEqual([products[0].id]));
  view.unmount();
  failPlan = true;
  const second = mount();
  await screen.findByText('Lawn plan unavailable.');
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  await waitFor(() => expect(totals()).toHaveLength(1));
  // Typed input after the restore triggers the debounced autosave with no live defaults loaded.
  fireEvent.change(totals()[0], { target: { value: '2' } });
  await waitFor(() => expect(JSON.parse(localStorage.getItem(key)).selectedProducts?.[0]?.amount ?? JSON.parse(localStorage.getItem(key)).selectedProducts?.[0]?.totalAmount).toBeTruthy(), { timeout: 3000 });
  expect(JSON.parse(localStorage.getItem(key)).lawnRemovedDefaultIds).toEqual([products[0].id]);
  expect(JSON.parse(localStorage.getItem(key)).lawnRemovedDefaultNames).toEqual({ [products[0].id]: products[0].name });
  second.unmount();
  mount();
  await screen.findByText('Lawn plan unavailable.');
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  await waitFor(() => expect(totals()).toHaveLength(1));
  const card = within(totals()[0].parentElement);
  fireEvent.change(card.getAllByRole('combobox')[2], { target: { value: 'broadcast_spray' } });
  fireEvent.change(card.getAllByRole('combobox')[1], { target: { value: 'fl_oz' } });
  fireEvent.change(card.getByPlaceholderText('Sq ft'), { target: { value: '1000' } });
  fireEvent.change(totals()[0], { target: { value: '2' } });
  fireEvent.click(screen.getByRole('button', { name: /complete & send recap/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0][1].lawnProtocolCompletion.skippedProducts).toEqual([{ productId: products[0].id, productName: products[0].name }]);
});

it('a removed default deleted from the catalog before the draft is restored is still submitted as a skipped product, named from the draft', async () => {
  enableDefaults();
  const view = mount();
  await waitFor(() => expect(totals()).toHaveLength(2));
  fireEvent.click(screen.getAllByRole('button', { name: 'Remove product' })[0]);
  await waitFor(() => expect(JSON.parse(localStorage.getItem(`waves_completion_draft_${service.id}`)).lawnRemovedDefaultNames).toEqual({ [products[0].id]: products[0].name }));
  view.unmount();
  // Hard-deleted from the catalog and gone from the reloaded plan: no live lookup can name it.
  failPlan = true;
  catalog = [];
  mount();
  await screen.findByText('Lawn plan unavailable.');
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  await waitFor(() => expect(totals()).toHaveLength(1));
  const card = within(totals()[0].parentElement);
  fireEvent.change(card.getAllByRole('combobox')[2], { target: { value: 'broadcast_spray' } });
  fireEvent.change(card.getAllByRole('combobox')[1], { target: { value: 'fl_oz' } });
  fireEvent.change(card.getByPlaceholderText('Sq ft'), { target: { value: '1000' } });
  fireEvent.change(totals()[0], { target: { value: '2' } });
  fireEvent.click(screen.getByRole('button', { name: /complete & send recap/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0][1].lawnProtocolCompletion.skippedProducts).toEqual([{ productId: products[0].id, productName: products[0].name }]);
});

it('a removed default re-added under a plan outage is applied, not skipped (pre-push audit P1)', async () => {
  enableDefaults();
  const view = mount();
  await waitFor(() => expect(totals()).toHaveLength(2));
  fireEvent.click(screen.getAllByRole('button', { name: 'Remove product' })[0]);
  await waitFor(() => expect(JSON.parse(localStorage.getItem(`waves_completion_draft_${service.id}`)).lawnRemovedDefaultIds).toEqual([products[0].id]));
  view.unmount();
  failPlan = true;
  mount();
  await screen.findByText('Lawn plan unavailable.');
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  await waitFor(() => expect(totals()).toHaveLength(1));
  fireEvent.change(screen.getByLabelText('Search products'), { target: { value: products[0].name } });
  fireEvent.click(screen.getByText(products[0].name));
  await waitFor(() => expect(totals()).toHaveLength(2));
  totals().forEach((input) => {
    const card = within(input.parentElement);
    fireEvent.change(card.getAllByRole('combobox')[2], { target: { value: 'broadcast_spray' } });
    fireEvent.change(card.getAllByRole('combobox')[1], { target: { value: 'fl_oz' } });
    fireEvent.change(card.getByPlaceholderText('Sq ft'), { target: { value: '1000' } });
    fireEvent.change(input, { target: { value: '2' } });
  });
  fireEvent.click(screen.getByRole('button', { name: /complete & send recap/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  const payload = submit.mock.calls[0][1];
  expect(payload.products.map((row) => row.productId).sort()).toEqual([products[0].id, secondProduct.id].sort());
  expect(payload.lawnProtocolCompletion?.skippedProducts ?? []).toEqual([]);
});

it('changing only the rate unit withdraws a plan-suggested rate and total instead of relabeling them, and returning to the plan unit restores them', async () => {
  enableDefaults();
  mount();
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['15', '10']));
  const rate = () => screen.getAllByPlaceholderText('Rate')[0];
  const rateUnit = () => within(totals()[0].parentElement).getAllByRole('combobox')[0];
  expect(rate().value).toBe('3');
  fireEvent.change(rateUnit(), { target: { value: 'lb' } });
  // 3 fl oz per 1,000 sq ft and 15 fl oz must never stand as 3 lb and 15 lb (Codex r12 P1).
  expect(rate().value).toBe('');
  expect(totals()[0].value).toBe('');
  expect(rateUnit().value).toBe('lb');
  expect(screen.getByRole('button', { name: /Product Actuals Required/ }).disabled).toBe(true);
  // A visit-area refresh cannot restore the withdrawn rate under the foreign unit; the area still follows.
  fireEvent.change(screen.getByLabelText('Area for this visit (sq ft)'), { target: { value: '4000' } });
  await waitFor(() => expect(totals()[1].value).toBe('8'));
  expect(rate().value).toBe('');
  expect(totals()[0].value).toBe('');
  expect(screen.getAllByPlaceholderText('Sq ft')[0].value).toBe('4000');
  fireEvent.change(rateUnit(), { target: { value: 'fl_oz' } });
  await waitFor(() => expect(rate().value).toBe('3'));
  expect(totals()[0].value).toBe('12');
});

it('a failed refresh that withdraws plan suggestions drops an untouched generated report', async () => {
  enableDefaults();
  mount();
  await waitFor(() => expect(totals()).toHaveLength(2));
  const notes = screen.getByPlaceholderText(/Notes about this service/);
  fireEvent.change(notes, { target: { value: 'Hand notes before generating.' } });
  fireEvent.click(screen.getAllByRole('button', { name: /generate ai/i })[0]);
  await waitFor(() => expect(notes.value).toContain('Applied the old products.'));
  failPlan = true;
  fireEvent.click(screen.getByRole('button', { name: 'Refresh plan' }));
  await screen.findByText('Plan could not be refreshed. Enter actual amounts or retry.');
  // The withdrawn rows are a changed product payload: prose grounded in the old rate cannot ride along (Codex r12 P1).
  expect(totals().map(input => input.value)).toEqual(['', '']);
  expect(notes.value).not.toContain('Applied the old products.');
  expect(notes.value).toContain('Hand notes before generating.');
});

it('a tierless visit with governed defaults still requires every product\'s actual amount', async () => {
  enableDefaults();
  render(<CompletionPanel service={{ ...service, waveguardTier: null }} products={catalog} onClose={() => {}} onSubmit={submit} />);
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['15', '10']));
  fireEvent.change(totals()[1], { target: { value: '' } });
  // No WaveGuard tier, but the server enabled completion defaults for the
  // explicit assignment: a governed row without an amount cannot close out
  // (Codex r8 P1).
  expect(screen.getByRole('button', { name: /Product Actuals Required/ }).disabled).toBe(true);
  expect(screen.queryByRole('button', { name: /complete & send recap/i })).toBeNull();
  fireEvent.change(totals()[1], { target: { value: '6' } });
  fireEvent.click(screen.getByRole('button', { name: /complete & send recap/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0][1].products.map(product => product.totalAmount)).toEqual([15, '6']);
});

it('a governed draft restored on a tierless visit whose plan failed at open still requires every actual amount', async () => {
  enableDefaults();
  const tierless = { ...service, waveguardTier: null };
  const view = render(<CompletionPanel service={tierless} products={catalog} onClose={() => {}} onSubmit={submit} />);
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['15', '10']));
  fireEvent.change(totals()[0], { target: { value: '9' } });
  await waitFor(() => expect(JSON.parse(localStorage.getItem(`waves_completion_draft_${service.id}`)).selectedProducts[0].totalAmount).toBe('9'));
  view.unmount();
  failPlan = true;
  render(<CompletionPanel service={tierless} products={catalog} onClose={() => {}} onSubmit={submit} />);
  await screen.findByText('Lawn plan unavailable.');
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['9', '']));
  // No tier and no loaded defaults, yet the restored row carries a withdrawn
  // suggestion: it cannot close out without its actual (pre-push audit P1).
  expect(screen.getByRole('button', { name: /Product Actuals Required/ }).disabled).toBe(true);
  expect(screen.queryByRole('button', { name: /complete & send recap/i })).toBeNull();
});

it('edits and removals on a governed draft restored under an initial plan outage survive a successful retry', async () => {
  enableDefaults();
  const view = mount();
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['15', '10']));
  fireEvent.change(totals()[0], { target: { value: '9' } });
  await waitFor(() => expect(JSON.parse(localStorage.getItem(`waves_completion_draft_${service.id}`)).selectedProducts[0].totalAmount).toBe('9'));
  view.unmount();
  failPlan = true;
  mount();
  await screen.findByText('Lawn plan unavailable.');
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['9', '']));
  // Defaults never loaded, but the rows are governed: a confirmed method, a
  // measured area and a removal recorded now must not be undone by the retry
  // (pre-push audit P1; the method is confirmed first — Codex r12 P1).
  fireEvent.change(within(totals()[1].parentElement).getAllByRole('combobox')[2], { target: { value: 'broadcast_spray' } });
  fireEvent.change(screen.getAllByPlaceholderText('Sq ft')[0], { target: { value: '1000' } });
  fireEvent.click(screen.getAllByRole('button', { name: 'Remove product' })[0]);
  await waitFor(() => expect(totals()).toHaveLength(1));
  failPlan = false;
  fireEvent.click(screen.getByRole('button', { name: 'Retry plan' }));
  await waitFor(() => expect(screen.queryByText('Lawn plan unavailable.')).toBeNull());
  await waitFor(() => expect(screen.queryByText('Updating plan suggestions…')).toBeNull());
  expect(totals()).toHaveLength(1);
  expect(screen.getAllByPlaceholderText('Sq ft')[0].value).toBe('1000');
});

it('a governed draft restored under an initial plan outage still submits its saved visit area', async () => {
  enableDefaults();
  const view = mount();
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['15', '10']));
  fireEvent.change(screen.getByLabelText('Area for this visit (sq ft)'), { target: { value: '1000' } });
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['3', '2']));
  await waitFor(() => expect(JSON.parse(localStorage.getItem(`waves_completion_draft_${service.id}`)).lawnAreaOverride).toBe('1000'));
  view.unmount();
  failPlan = true;
  mount();
  await screen.findByText('Lawn plan unavailable.');
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['', '']));
  // The withdrawn rows ask for the method, the actual area and amount; the
  // visit area itself was restored from the draft.
  // The unverified plan's units went with its values (Codex r13 P1): the tech picks the amount unit too.
  totals().forEach((input) => fireEvent.change(within(input.parentElement).getAllByRole('combobox')[2], { target: { value: 'broadcast_spray' } }));
  totals().forEach((input) => fireEvent.change(within(input.parentElement).getAllByRole('combobox')[1], { target: { value: 'fl_oz' } }));
  screen.getAllByPlaceholderText('Sq ft').forEach((input) => fireEvent.change(input, { target: { value: '1000' } }));
  fireEvent.change(totals()[0], { target: { value: '3' } });
  fireEvent.change(totals()[1], { target: { value: '2' } });
  fireEvent.click(screen.getByRole('button', { name: /complete & send recap/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  // Defaults never loaded, but the entered 1,000 sq ft is the visit area the
  // server must plan and record against — not the full saved lawn.
  expect(submit.mock.calls[0][1].lawnProtocolCompletion).toEqual({ treatedSqft: 1000 });
});

it('an area-only governed draft (no default rows, nothing removed) restored under a plan outage is not deleted when a typed field is erased again', async () => {
  withdrawDefaults = true;
  enableDefaults();
  const view = mount();
  await waitFor(() => expect(screen.getByLabelText('Area for this visit (sq ft)')).toBeTruthy());
  fireEvent.change(screen.getByLabelText('Area for this visit (sq ft)'), { target: { value: '1000' } });
  const key = `waves_completion_draft_${service.id}`;
  await waitFor(() => expect(JSON.parse(localStorage.getItem(key)).lawnAreaOverride).toBe('1000'));
  view.unmount();
  failPlan = true;
  mount();
  await screen.findByText('Lawn plan unavailable.');
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  // Typing mints this mount's snapshot; erasing it again re-evaluates the
  // draft. With no live defaults and nothing removed, the restored visit
  // area alone must keep the draft alive — before the fix the form read as
  // empty and the autosave deleted the draft, so a reload or billing detour
  // lost the measured area and the ledger recorded it as null.
  const notes = screen.getByPlaceholderText(/Notes about this service/);
  fireEvent.change(notes, { target: { value: 'x' } });
  await waitFor(() => expect(JSON.parse(localStorage.getItem(key)).notes).toBe('x'), { timeout: 3000 });
  fireEvent.change(notes, { target: { value: '' } });
  await new Promise((resolve) => setTimeout(resolve, 1500));
  expect(localStorage.getItem(key)).not.toBeNull();
  expect(JSON.parse(localStorage.getItem(key)).lawnAreaOverride).toBe('1000');
});

it('an area-only draft restored while the completion flag is still cold keeps its area once the flag resolves under a plan outage', async () => {
  withdrawDefaults = true;
  enableDefaults();
  const view = mount();
  await waitFor(() => expect(screen.getByLabelText('Area for this visit (sq ft)')).toBeTruthy());
  fireEvent.change(screen.getByLabelText('Area for this visit (sq ft)'), { target: { value: '1000' } });
  const key = `waves_completion_draft_${service.id}`;
  await waitFor(() => expect(JSON.parse(localStorage.getItem(key)).lawnAreaOverride).toBe('1000'));
  view.unmount();
  failPlan = true;
  delayFlags = true;
  refetchFlags();
  mount();
  await waitFor(() => expect(flagResolvers).toHaveLength(1));
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  // While the flag is cold the flag-derived area clause reads false, so
  // the autosave's verdict on this draft is provisional. Typing and erasing
  // a field re-evaluates it in that state.
  const notes = screen.getByPlaceholderText(/Notes about this service/);
  fireEvent.change(notes, { target: { value: 'x' } });
  await waitFor(() => expect(JSON.parse(localStorage.getItem(key)).notes).toBe('x'), { timeout: 3000 });
  fireEvent.change(notes, { target: { value: '' } });
  await new Promise((resolve) => setTimeout(resolve, 1500));
  // The flag resolves true while the plan request fails. The autosave
  // re-evaluates on the flag itself (a dependency since Codex #4365 r2):
  // the measured area is draft content under the resolved flag, so a later
  // erase cycle, unmount or reload cannot lose it.
  await act(async () => { flagResolvers[0](); });
  await screen.findByText('Lawn plan unavailable.');
  await waitFor(() => expect(JSON.parse(localStorage.getItem(key) || 'null')?.lawnAreaOverride).toBe('1000'), { timeout: 3000 });
  fireEvent.change(notes, { target: { value: 'y' } });
  await waitFor(() => expect(JSON.parse(localStorage.getItem(key)).notes).toBe('y'), { timeout: 3000 });
  fireEvent.change(notes, { target: { value: '' } });
  await new Promise((resolve) => setTimeout(resolve, 1500));
  expect(JSON.parse(localStorage.getItem(key) || 'null')?.lawnAreaOverride).toBe('1000');
}, 15000);

it('changing visits after a governed draft was restored under a plan outage drops the first visit\'s area and rows', async () => {
  enableDefaults();
  const view = mount();
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['15', '10']));
  fireEvent.change(screen.getByLabelText('Area for this visit (sq ft)'), { target: { value: '1000' } });
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['3', '2']));
  await waitFor(() => expect(JSON.parse(localStorage.getItem(`waves_completion_draft_${service.id}`)).lawnAreaOverride).toBe('1000'));
  view.unmount();
  failPlan = true;
  const second = mount();
  await screen.findByText('Lawn plan unavailable.');
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['', '']));
  failPlan = false;
  second.rerender(<CompletionPanel service={{ ...service, id: 'second-visit' }} products={catalog} onClose={() => {}} onSubmit={submit} />);
  // The second visit plans against its own saved lawn: no build request
  // carries the first visit's 1,000 sq ft, and its rows are its own.
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['15', '10']));
  expect(screen.getByLabelText('Area for this visit (sq ft)').value).toBe('5000');
  expect(fetch.mock.calls.filter(([url, options]) => url.includes('treatment-plans/second-visit') && options?.body)
    .map(([, options]) => JSON.parse(options.body).lawnSqft)).toEqual([]);
});

it('changing visits after a partial-zone edit gives the next visit its own full zones, saved area and defaults', async () => {
  enableDefaults();
  const view = mount();
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['15', '10']));
  const areas = document.getElementById('cp-areas-treated-desktop');
  fireEvent.click(areas);
  fireEvent.click(within(areas.parentElement).getByRole('button', { name: 'Back yard', exact: true }));
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['', '']));
  expect(screen.getByLabelText('Area for this visit (sq ft)').value).toBe('');
  view.rerender(<CompletionPanel service={{ ...service, id: 'second-visit' }} products={catalog} onClose={() => {}} onSubmit={submit} />);
  // The first visit's zone subset must not seed the second visit or clear its
  // saved lawn area (Codex r10 P1).
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['15', '10']));
  expect(screen.getByLabelText('Area for this visit (sq ft)').value).toBe('5000');
  fireEvent.click(screen.getByRole('button', { name: /complete & send recap/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0][1].products.map(row => row.applicationArea)).toEqual(['Front yard, Back yard, Side yards', 'Front yard, Back yard, Side yards']);
});


it.each([
  ['reviewed', { sqft: 4200, source: 'field', reviewedAt: '2026-09-27' }],
  ['recorded but not reviewed', { sqft: 4200, source: 'recorded', reviewedAt: null }],
])('a %s lawn area is the whole-lawn default: no area card, plan amounts derived, a manual total stays separate', async (_label, lawn) => {
  enableDefaults();
  propertyAreas = { enabled: true, propertyId: 'property-a', version: 'a'.repeat(64), areas: { lawn, beds: null, mosquito: null } };
  mount();
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['12.6', '8.4']));
  expect(screen.queryByLabelText('Area for this visit (sq ft)')).toBeNull();
  // The technician types nothing: no Property areas card, no Area treated box.
  expect(screen.queryByLabelText('Area treated today (sq ft)')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Review areas' })).toBeNull();
  expect(screen.queryByText('Property areas')).toBeNull();
  fireEvent.change(totals()[0], { target: { value: '8' } });
  fireEvent.click(screen.getByRole('button', { name: /complete & send recap/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  // The property default, not a per-visit entry: no explicitVisitArea.
  expect(submit.mock.calls[0][1].propertyServiceArea).toEqual({ propertyId: 'property-a', version: 'a'.repeat(64), kind: 'lawn', treatedSqft: 4200 });
  expect(submit.mock.calls[0][1].lawnProtocolCompletion.treatedSqft).toBe(4200);
  expect(fetch.mock.calls.some(([url, opts]) => url.includes('property-areas') && opts.method === 'PUT')).toBe(false);
});

it('a restored lawn area the tech typed earlier still wins over the recorded area, stays visible, and can be cleared', async () => {
  propertyAreas = { enabled: true, propertyId: 'property-a', version: 'a'.repeat(64), areas: {
    lawn: { sqft: 4200, source: 'recorded', reviewedAt: null }, beds: null, mosquito: null,
  } };
  localStorage.setItem(`waves_completion_draft_${service.id}`, JSON.stringify({
    serviceId: service.id, savedAt: Date.now(), notes: 'Fixture notes',
    selectedProducts: [{ productId: 'test-k', rate: 3, rateUnit: 'fl_oz', totalAmount: 6, amountUnit: 'fl_oz', areaValue: 2000, areaUnit: 'sqft' }],
    lawnAreaOverride: '2000', lawnAreaOverrideFor: 'property-a|',
  }));
  mount();
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  await waitFor(() => expect(screen.getByLabelText('Area treated today (sq ft)').value).toBe('2000'));
  fireEvent.click(await screen.findByRole('button', { name: /complete & send recap/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0][1].propertyServiceArea).toEqual({ propertyId: 'property-a', version: 'a'.repeat(64), kind: 'lawn', treatedSqft: 2000, explicitVisitArea: true });
  // Clearing it returns to the whole recorded lawn and the card goes away.
  fireEvent.click(screen.getByRole('button', { name: 'Use property area' }));
  await waitFor(() => expect(screen.queryByLabelText('Area treated today (sq ft)')).toBeNull());
  fireEvent.click(await screen.findByRole('button', { name: /complete & send recap/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
  expect(submit.mock.calls[1][1].propertyServiceArea).toEqual({ propertyId: 'property-a', version: 'a'.repeat(64), kind: 'lawn', treatedSqft: 4200 });
});

it('a palm feed added by hand never takes or follows the shared lawn area under lawn defaults', async () => {
  enableDefaults();
  propertyAreas = { enabled: true, propertyId: 'property-a', version: 'a'.repeat(64), areas: {
    lawn: { sqft: 4200, source: 'field', reviewedAt: '2026-09-27' }, beds: null, mosquito: null,
  } };
  const palm = { id: 'palm-feed', name: 'Fixture 8-0-12 Palm', category: 'fertilizer', application_method: 'granular_broadcast', rate_unit: 'lb', default_rate_per_1000: 1.3 };
  render(<CompletionPanel service={service} products={[...catalog, palm]} onClose={() => {}} onSubmit={submit} />);
  await waitFor(() => expect(totals()).toHaveLength(2));
  fireEvent.change(screen.getByLabelText('Search products'), { target: { value: palm.name } });
  fireEvent.click(screen.getByText(palm.name));
  await waitFor(() => expect(totals()).toHaveLength(3));
  expect(screen.getAllByPlaceholderText('Sq ft')[2].value).toBe('');
  expect(screen.getAllByPlaceholderText('Sq ft')[0].value).toBe('4200');
});

it.each([null, { sqft: 4200, source: 'imagery', reviewedAt: null }, { sqft: 0, source: 'field', reviewedAt: '2026-09-27' }, { sqft: 0, source: 'recorded', reviewedAt: null }])('a missing, estimate-only or zero shared lawn area (no recorded whole lawn) keeps the area card and clears planner quantities without an invalid request: %j', async lawn => {
  enableDefaults();
  propertyAreas = { enabled: true, propertyId: 'property-a', version: 'a'.repeat(64), areas: {
    lawn, beds: null, mosquito: null,
  } };
  mount();
  await screen.findByRole('button', { name: 'Review areas' });
  // The real planner accepts null and rejects 0; server route tests pin that
  // contract. Do not let the permissive UI fixture hide invalid serialization.
  await waitFor(() => {
    const requests = fetch.mock.calls.filter(([url, options]) => url.includes('treatment-plans') && options?.body);
    expect(requests.length).toBeGreaterThan(0);
    expect(JSON.parse(requests.at(-1)[1].body).lawnSqft).toBeNull();
  });
  await waitFor(() => expect(totals().map(input => input.value)).toEqual(['', '']));
  expect(screen.getByLabelText('Area treated today (sq ft)').value).toBe(lawn?.reviewedAt ? String(lawn.sqft) : '');
});
