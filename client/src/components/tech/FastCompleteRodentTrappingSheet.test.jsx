// @vitest-environment jsdom
// Rodent trapping short form: what it asks for each kind of visit, what holds
// Complete, and the /complete body checked against the server's own rules.
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../lib/service-photo-recovery', async (original) => ({
  ...(await original()), getServicePhotos: async () => ({ staged: true, photos: [] }),
}));
vi.mock('../../lib/completion-photo', () => ({
  prepareCompletionPhoto: async (file) => ({ data: `data:image/jpeg;base64,${file.name}`, name: file.name, capturedAt: null }),
}));
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import FastCompleteRodentTrappingSheet from './FastCompleteRodentTrappingSheet';
import { validateTypedFindings } from '../../../../server/services/service-report/activity-indicators.js';

vi.setConfig({ testTimeout: 30000 });
beforeEach(() => { vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const VISIT = {
  id: 'svc-r', customerId: 'cust-1', propertyId: 'prop-1', catalogServiceId: 'cat-r', serviceKey: 'rodent_trapping',
  serviceType: 'Rodent Trapping Service', scheduledDate: '2026-12-23', address: { line1: '100 Sample Street' }, status: 'confirmed',
};
const SERVICE = { id: 'svc-r', customerName: 'Pat Sample', serviceType: 'Rodent Trapping Service', address: '100 Sample Street' };

async function open({ serviceKey = 'rodent_trapping', traps = 0 } = {}) {
  const calls = [];
  const request = vi.fn(async (path, options) => {
    calls.push({ path, options });
    if (path.endsWith('/rodent-trapping/fast-context')) return { enabled: true, eligible: true, reason: null, service: { ...VISIT, serviceKey }, wrapUp: false };
    if (path.endsWith('/property-map')) return { available: true, stations: Array.from({ length: traps }, (_, i) => ({ id: `t${i}`, number: i + 1, program: 'trapping' })) };
    if (path.endsWith('/complete')) return { success: true };
    return {};
  });
  render(<FastCompleteRodentTrappingSheet service={SERVICE} request={request} operatorId="tech-1" onClose={vi.fn()} onCompleted={vi.fn()} onFullForm={vi.fn()} />);
  await waitFor(() => expect(screen.queryByText('Loading…')).toBeNull());
  await waitFor(() => expect(screen.queryByText(/Checking for an unfinished/)).toBeNull());
  return { body: () => JSON.parse(calls.findLast((call) => call.path.endsWith('/complete')).options.body) };
}
const tap = (name) => fireEvent.click(screen.getByRole('button', { name }));
const choice = (question, name) => within(screen.getByRole('heading', { name: question }).closest('section')).getByRole('button', { name });
const answer = (question, name) => fireEvent.click(choice(question, name));
const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const note = (value) => fireEvent.change(screen.getByPlaceholderText(/Where the traps are/), { target: { value } });
const footer = () => document.querySelector('.tech-visit-complete');
const page = () => document.querySelector('.tech-visit-form-area').textContent;
async function addPhoto(label) {
  fireEvent.change(screen.getByLabelText(`${label} photo file`), { target: { files: [new File(['x'], `${label}.jpg`, { type: 'image/jpeg' })] } });
  await screen.findByRole('button', { name: `Retake ${label} photo` });
}
const finish = async () => { fireEvent.click(footer()); await screen.findByText('Rodent trapping complete'); };
const accepted = (values) => validateTypedFindings({ type: 'rodent_trapping', values, expectedType: 'rodent_trapping', enforceRequired: true });

describe('rodent trapping short form', () => {
  test('setting traps: each question holds in turn, and the record is one the server accepts', async () => {
    const { body } = await open();
    const holds = (text) => { expect(footer().disabled).toBe(true); expect(page()).toContain(text); };
    note('Droppings in the attic. Reset the garage door. Set traps in the attic. Recommend sealing the roof gap.');
    holds('Were you setting, checking or taking out traps?');
    answer('This visit', 'Setting traps');
    holds('How many traps did you set?');
    type('Traps set', '0');
    holds('How many traps did you set?');
    type('Traps set', '8 traps');
    holds('Which rodent is it?');
    answer('Which rodent?', 'Roof rat');
    holds('How active is it?');
    answer('How active?', 'Medium');
    expect(screen.queryByRole('button', { name: 'Traps reset' })).toBeNull(); // not work a setup can record
    expect(footer().textContent).toBe('Add the 2 required photos');
    await addPhoto('Traps');
    await addPhoto('Signs or way in');
    await finish();

    const sent = body();
    expect(sent.structuredFindings).toEqual({ type: 'rodent_trapping', quoted: ['trap_activity_locations', 'recommendations'], values: {
      species: 'Roof rat', evidence_observed: 'Droppings', trap_visit_type: 'Initial setup', traps_checked: '8',
      trap_activity_locations: 'Droppings in the attic. Set traps in the attic.',
    } });
    expect(accepted(sent.structuredFindings.values)).toEqual({ ok: true, errors: [], missing: [] });
    expect(sent).toMatchObject({ activityScore: 3, recommendations: ['Recommend sealing the roof gap.'], products: [] });
    expect(sent.completionPhotos.map((photo) => photo.caption)).toEqual(['Traps', 'What we found']);
    expect(sent).not.toHaveProperty('termiteStations');
  });

  test('a booked check opens as one; None beside a catch and a missing count are reminders, not holds', async () => {
    const { body } = await open({ serviceKey: 'rodent_trapping_followup' });
    expect(choice('This visit', 'Checking traps').getAttribute('aria-pressed')).toBe('true');
    note('Reset the attic traps.');
    answer('Which rodent?', 'More than one');
    answer('How active?', 'None');
    tap('Can’t take the photos?');
    expect(page()).toContain('No trap count yet.');
    type('Traps checked', '8');
    type('Caught', '2');
    expect(page()).toContain('You caught 2, but activity says None.');
    expect(footer().disabled).toBe(false);
    await finish();
    const { activityScore, structuredFindings: { values } } = body();
    expect(activityScore).toBe(0);
    expect(values).toEqual({ species: 'Mixed', trap_visit_type: 'Follow-up check', traps_checked: '8', captures: '2', trap_actions: 'Traps reset' });
    expect(accepted(values)).toEqual({ ok: true, errors: [], missing: [] });
  });

  test('taking traps out warns when some on the map are left, and does not say all came out', async () => {
    const { body } = await open({ traps: 8 });
    await waitFor(() => expect(choice('This visit', 'Checking traps').getAttribute('aria-pressed')).toBe('true'));
    answer('This visit', 'Taking traps out');
    answer('Which rodent?', 'Not sure');
    answer('How active?', 'None');
    tap('Can’t take the photos?');
    type('Traps taken out', '0');
    expect(footer().disabled).toBe(true);
    type('Traps taken out', '6');
    expect(page()).toContain('Removed 6 of 8 traps');
    expect(footer().disabled).toBe(false);
    type('Traps taken out', '8');
    expect(page()).not.toContain('of 8 traps');
    await finish();
    const { values } = body().structuredFindings;
    expect(values).toEqual({ species: 'Unknown', trap_visit_type: 'Follow-up check', traps_removed: '8', trap_actions: 'All traps removed (final check)' });
    expect(accepted(values)).toEqual({ ok: true, errors: [], missing: [] });
  });
});
