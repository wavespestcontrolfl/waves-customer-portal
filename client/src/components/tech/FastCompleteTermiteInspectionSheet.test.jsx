// @vitest-environment jsdom
// Termite inspection short form: what it asks, what holds Complete, and the
// /complete body checked against the server's own rules.
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../lib/service-photo-recovery', async (original) => ({
  ...(await original()), getServicePhotos: async () => ({ staged: true, photos: [] }),
}));
vi.mock('../../lib/completion-photo', () => ({
  prepareCompletionPhoto: async (file) => ({ data: `data:image/jpeg;base64,${file.name}`, name: file.name, capturedAt: null }),
}));
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import FastCompleteTermiteInspectionSheet from './FastCompleteTermiteInspectionSheet';
import { validateTypedFindings } from '../../../../server/services/service-report/activity-indicators.js';

vi.setConfig({ testTimeout: 30000 });
beforeEach(() => { vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const VISIT = {
  id: 'svc-i', customerId: 'cust-1', propertyId: 'prop-1', catalogServiceId: 'cat-i', serviceKey: 'termite_inspection',
  serviceType: 'Termite Inspection Service', scheduledDate: '2026-12-23', address: { line1: '100 Sample Street' }, status: 'confirmed',
};
const SERVICE = { id: 'svc-i', customerName: 'Pat Sample', serviceType: 'Termite Inspection Service', address: '100 Sample Street' };

async function open({ context = {}, service = {}, refuse } = {}) {
  const calls = [];
  const request = vi.fn(async (path, options) => {
    calls.push({ path, options });
    if (path.endsWith('/termite-inspection/fast-context')) {
      if (context instanceof Error) throw context;
      return { enabled: true, eligible: true, reason: null, service: VISIT, wrapUp: false, ...context };
    }
    if (path.endsWith('/complete')) { if (refuse?.length) throw refuse.shift(); return { success: true }; }
    return {};
  });
  render(<FastCompleteTermiteInspectionSheet service={{ ...SERVICE, ...service }} request={request} operatorId="tech-1" onClose={vi.fn()} onCompleted={vi.fn()} onFullForm={vi.fn()} />);
  await waitFor(() => expect(screen.queryByText('Loading…')).toBeNull());
  await waitFor(() => expect(screen.queryByText(/Checking for an unfinished/)).toBeNull());
  return { body: () => JSON.parse(calls.findLast((call) => call.path.endsWith('/complete')).options.body) };
}
const tap = (name) => fireEvent.click(screen.getByRole('button', { name }));
const answer = (question, name) => fireEvent.click(within(screen.getByRole('heading', { name: question }).closest('section')).getByRole('button', { name }));
const note = (value) => fireEvent.change(screen.getByPlaceholderText(/Where you looked/), { target: { value } });
const footer = () => document.querySelector('.tech-visit-complete');
async function addPhoto(label) {
  fireEvent.change(screen.getByLabelText(`${label} photo file`), { target: { files: [new File(['x'], `${label}.jpg`, { type: 'image/jpeg' })] } });
  await screen.findByRole('button', { name: `Retake ${label} photo` });
}
const accepted = (values) => validateTypedFindings({ type: 'termite_inspection', values, expectedType: 'termite_inspection', enforceRequired: true });

describe('termite inspection short form', () => {
  test('a clean inspection completes with a record the server accepts, and asks no termite type or product', async () => {
    const { body } = await open();
    for (const gone of [/activity score/i, /Products used/i, /Infestation extent/i, /Recommended treatment/i, /Credit this inspection/i]) expect(screen.queryByText(gone)).toBeNull();
    note('Walked the outside and the garage. No tubes.');
    answer('What did you find?', 'Nothing');
    expect(screen.queryByText('Which termites?')).toBeNull();
    answer('Could you check everywhere?', 'Yes');
    answer('Notice posted?', 'Yes');
    expect(footer().textContent).toBe('Add the 2 required photos');
    await addPhoto('Outside');
    await addPhoto('Inside');
    fireEvent.click(footer());
    await screen.findByText('Termite inspection complete');

    const sent = body();
    expect(sent.structuredFindings).toEqual({ type: 'termite_inspection', quoted: ['infestation_extent', 'treatment_recommendation'], values: {
      areas_inspected: 'Outside of the home, Garage', areas_not_inspected: 'None', termite_type: 'None observed', activity_status: 'No activity', inspection_notice_affixed: 'Yes',
    } });
    expect(accepted(sent.structuredFindings.values)).toEqual({ ok: true, errors: [], missing: [] });
    expect(sent.products).toEqual([]);
    expect(sent.completionPhotos.map((photo) => photo.caption)).toEqual(['Outside', 'Inside']);
    expect(sent.technicianNotes).toBe('Walked the outside and the garage. No tubes.');
    expect(sent.expectedVisit).toBeTruthy();
    expect(sent).not.toHaveProperty('activityScore');
    expect(sent).not.toHaveProperty('offerInspectionCredit');
  });

  test('each unanswered question holds in turn; the answers are never read from the note', async () => {
    const { body } = await open();
    note('Active drywood termites in the attic. Posted the notice. Checked everywhere. Recommend treating the attic.');
    expect(document.querySelectorAll('.tech-visit-choice-section [aria-pressed="true"]')).toHaveLength(2); // Customer, and the quoted advice
    const holds = (text) => { expect(footer().disabled).toBe(true); expect(document.querySelector('.tech-visit-form-area').textContent).toContain(text); };
    answer('What did you find?', 'Active');
    holds('Which termites did you find?');
    answer('Which termites?', 'Not sure');
    answer('Could you check everywhere?', 'No');
    holds('Say where you couldn’t check, and why.');
    fireEvent.change(screen.getByLabelText('Where you couldn’t check, and why'), { target: { value: 'Attic past the decking' } });
    holds('Was the notice posted?');
    answer('Notice posted?', 'No');
    holds('Post the notice, then tap Yes.');
    answer('Notice posted?', 'Yes');
    tap('Can’t take the photos?');
    expect(footer().disabled).toBe(false);
    fireEvent.click(footer());
    await screen.findByText('Termite inspection complete');
    const { values } = body().structuredFindings;
    expect(values).toMatchObject({ termite_type: 'Unknown', activity_status: 'Active infestation', areas_not_inspected: 'Attic past the decking',
      infestation_extent: 'Active drywood termites in the attic.', treatment_recommendation: 'Recommend treating the attic.' });
    expect(accepted(values)).toEqual({ ok: true, errors: [], missing: [] });
  });

  test('the inspection credit rides only where the full form offers it, on until turned off', async () => {
    const { body } = await open({ service: { inspectionCredit: true } });
    const credit = screen.getByRole('button', { name: /Credit this inspection/ });
    expect(credit.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(credit);
    answer('What did you find?', 'Old damage');
    answer('Which termites?', 'Subterranean');
    answer('Could you check everywhere?', 'Yes');
    answer('Notice posted?', 'Yes');
    tap('Can’t take the photos?');
    fireEvent.click(footer());
    await screen.findByText('Termite inspection complete');
    expect(body().offerInspectionCredit).toBe(false);
  });

  test('a refused word is named without holding; a line the server refuses can be tapped off and sent again', async () => {
    const refusal = Object.assign(new Error('This completion contains wording we can\'t put on a customer report (odd).'), { status: 422, code: 'typed_recommendations_banned_copy' });
    const { body } = await open({ refuse: [refusal] });
    note('Active infestation in the garage. Recommend an odd treatment.');
    answer('What did you find?', 'Nothing');
    answer('Could you check everywhere?', 'Yes');
    answer('Notice posted?', 'Yes');
    tap('Can’t take the photos?');
    expect(screen.getByText(/The report can’t say “infestation”/)).toBeTruthy();
    expect(footer().disabled).toBe(false);
    fireEvent.click(footer());
    await screen.findByText(/wording we can't put on a customer report/);
    tap('Recommend an odd treatment.');
    fireEvent.click(footer());
    await screen.findByText('Termite inspection complete');
    expect(body().structuredFindings.values).not.toHaveProperty('treatment_recommendation');
  });

  test('a visit the server refuses points to the full form; a failed read offers Retry', async () => {
    await open({ context: { eligible: false, reason: 'grouped_visit' } });
    expect(screen.getByText('This visit needs the full form.')).toBeTruthy();
    cleanup();
    await open({ context: Object.assign(new Error('not_termite_inspection'), { status: 409 }) });
    expect(screen.getByText('This visit needs the full form.')).toBeTruthy();
    cleanup();
    await open({ context: { eligible: false, reason: 'profile_unavailable' } });
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });
});
