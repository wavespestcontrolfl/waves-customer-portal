// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import LawnAssessmentPanel from './LawnAssessmentPanel';
import { CompletionPanel } from './SchedulePage';

const scores = { turf_density: 80, weed_suppression: 80, color_health: null, fungus_control: 85, thatch_level: 85, stress_damage: 85 };
const assessment = { id: 'fixture-assessment', confirmed_by_tech: false, ...scores };
const message = 'Scores saved. Complete the missing scores before confirming.';
const notConfirmed = 'The photos were not confirmed. Try again.';
const service = { id: 'fixture-service', customerId: 'fixture-customer', serviceType: 'Every 6 Weeks Lawn Care Service', completionProfile: { serviceKey: 'lawn', requiresProducts: false }, scheduledDate: '2026-09-09', status: 'on_site', price: 0 };
let confirmation;
let loadedAssessment;
let analysisScores;
let visitAssessment;
beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('waves_admin_token', 'fixture-token');
  localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'technician' }));
  localStorage.setItem('lawn_guide_seen', '1');
  vi.stubGlobal('alert', vi.fn());
  vi.stubGlobal('Image', class { width = 1; height = 1; set src(_value) { queueMicrotask(() => this.onload?.()); } });
  confirmation = { success: true, confirmed: false, missingScores: ['color_health'], assessment };
  loadedAssessment = assessment;
  analysisScores = scores;
  visitAssessment = null;
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    let data = {};
    if (url.includes('feature-flags')) data = { flags: {} };
    if (url.includes('lawn-assessment/customers')) data = { customers: [{ id: 'fixture-customer', firstName: 'Fixture', lastName: 'Lawn' }] };
    if (url.includes('lawn-assessment/service/')) data = { assessment: loadedAssessment, visitAssessment };
    if (url.endsWith('lawn-assessment/assess')) data = { assessment, adjustedScores: analysisScores, displayScores: analysisScores, visitAssessment };
    if (url.endsWith('lawn-assessment/confirm')) data = confirmation;
    if (url.includes('lawn-assessment/history')) data = { history: [] };
    if (url.includes('treatment-plans')) data = { plan: { protocol: {}, mixCalculator: { items: [] } } };
    if (url.includes('property-map')) data = { available: false, stationsLoaded: true };
    if (url.includes('completion-actions')) data = { actions: [] };
    return { ok: true, json: async () => data };
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('keeps the field panel editable after a pending save and accepts a later legacy success response', async () => {
  const view = render(<LawnAssessmentPanel />);
  fireEvent.click(await screen.findByRole('button', { name: 'Assess' }));
  fireEvent.change(view.container.querySelector('input[type="file"]'), {
    target: { files: [new File(['fixture'], 'lawn.jpg', { type: 'image/jpeg' })] },
  });
  const analyze = await screen.findByRole('button', { name: /Analyze 1 Photo/ });
  fireEvent.click(analyze);
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm Scores' }));
  await screen.findByText(message);
  expect(screen.queryByText('0%')).toBeNull();
  // color_health is the one AI-blank metric: one fill-in entry, never a 0%.
  expect(screen.getAllByText('AI left this blank')).toHaveLength(1);
  expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Retake' }).disabled).toBe(false);
  expect(screen.getByRole('button', { name: 'Confirm Scores' }).disabled).toBe(false);

  // Existing deployments omit the new top-level confirmed field.
  confirmation = { success: true, assessment: { ...assessment, confirmed_by_tech: true } };
  fireEvent.click(screen.getByRole('button', { name: 'Confirm Scores' }));
  await screen.findByRole('button', { name: 'Done' });
  expect(screen.getByText('Assessment confirmed.')).toBeTruthy();
});

it('allows explicit technician scores when analysis returned no scores', async () => {
  analysisScores = null;
  const view = render(<LawnAssessmentPanel />);
  fireEvent.click(await screen.findByRole('button', { name: 'Assess' }));
  fireEvent.change(view.container.querySelector('input[type="file"]'), {
    target: { files: [new File(['fixture'], 'lawn.jpg', { type: 'image/jpeg' })] },
  });
  fireEvent.click(await screen.findByRole('button', { name: /Analyze 1 Photo/ }));
  // Every metric is AI-blank here, so every tile is a fill-in entry.
  fireEvent.change(await screen.findByLabelText('Enter Turf Density'), { target: { value: '5' } });
  fireEvent.change(screen.getByLabelText('Enter Fungus Control'), { target: { value: '0' } });
  fireEvent.click(screen.getByRole('button', { name: 'Confirm Scores' }));
  await screen.findByText(message);
  const sent = JSON.parse(fetch.mock.calls.find(([url]) => url.endsWith('lawn-assessment/confirm'))[1].body);
  expect(sent.adjustedScores).toEqual({ turf_density: 5, fungus_control: 0 });
  // Untouched unavailable metrics remain unknown, never invented defaults,
  // and every tile still says the AI left it blank once it is filled.
  expect(screen.getAllByText('AI left this blank')).toHaveLength(5);
});

it('keeps a pending assessment out of closeout and allows a later completed confirmation', async () => {
  const submit = vi.fn().mockRejectedValue(new Error('Fixture submit'));
  render(<CompletionPanel service={service} products={[]} onClose={() => {}} onSubmit={submit} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm photos' }));
  await screen.findByText(notConfirmed);
  expect(screen.queryByText('0/100')).toBeNull();
  const confirmBody = JSON.parse(fetch.mock.calls.find(([url]) => url.endsWith('lawn-assessment/confirm'))[1].body);
  // No score is shown, asked for or posted; the server keeps the saved ones.
  expect(confirmBody).not.toHaveProperty('adjustedScores');
  expect(screen.queryByLabelText(/score/i)).toBeNull();
  expect(screen.queryByText('Photos confirmed')).toBeNull();
  expect(screen.getByRole('button', { name: 'Confirm photos' }).disabled).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: /complete & send recap/i }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0][1].lawnAssessmentId).toBeNull();

  confirmation = { success: true, confirmed: true, assessment: { ...assessment, confirmed_by_tech: true, color_health: 75 } };
  fireEvent.click(screen.getByRole('button', { name: 'Confirm photos' }));
  await screen.findByText('Photos confirmed');
  expect(screen.queryByText(notConfirmed)).toBeNull();
});

const savedVisit = () => ({
  runId: 'fixture-run', status: 'complete',
  findings: [{ finding_id: 'F1', name: 'Possible drought', confidence: 'low', photo_refs: [1], observed_evidence: ['Dry leaf blades'], confirmation_step: 'Check soil moisture' }],
  reviewedFindings: [{ finding_id: 'F1', keep: false, name: 'thinning turf', renamed: true, tech_note: 'Checked soil moisture' }],
  addedDetails: [{ finding_id: 'T3', name: 'Thin patch by front walkway', zone: 'front' }],
  observations: 'Photo observations',
  reconciliation: { products: [{ product_name: 'Stored treatment', addresses_findings: ['T3'] }] },
  photoQuality: [],
});

it('restores saved review decisions in closeout and preserves them across a pending confirmation', async () => {
  visitAssessment = savedVisit();
  loadedAssessment = { ...assessment, observations: 'Previously edited observations' };
  confirmation = { ...confirmation, visitAssessment };
  render(<CompletionPanel service={service} products={[]} onClose={() => {}} onSubmit={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm photos' }));
  await screen.findByText(notConfirmed);
  let sent = JSON.parse(fetch.mock.calls.filter(([url]) => url.endsWith('lawn-assessment/confirm')).at(-1)[1].body);
  expect(sent.reviewedFindings).toEqual([{ finding_id: 'F1', keep: false, name: 'thinning turf', tech_note: 'Checked soil moisture' }]);
  expect(sent.addedDetails).toEqual([{ text: 'Thin patch by front walkway', zone: 'front' }]);
  expect(sent).not.toHaveProperty('appliedProducts');
  expect(sent).not.toHaveProperty('observationEdit');
  fireEvent.click(screen.getByRole('button', { name: 'Confirm photos' }));
  await waitFor(() => expect(fetch.mock.calls.filter(([url]) => url.endsWith('lawn-assessment/confirm'))).toHaveLength(2));
  sent = JSON.parse(fetch.mock.calls.filter(([url]) => url.endsWith('lawn-assessment/confirm')).at(-1)[1].body);
  expect(sent.reviewedFindings[0]).toMatchObject({ finding_id: 'F1', keep: false, name: 'thinning turf' });
});

it('sends visit review state from the field panel and adopts saved decisions returned by confirmation', async () => {
  visitAssessment = savedVisit();
  confirmation = { ...confirmation, visitAssessment: { ...savedVisit(), reviewedFindings: [{ finding_id: 'F1', keep: true, name: 'Possible drought', renamed: false, tech_note: 'Saved note' }] } };
  const view = render(<LawnAssessmentPanel />);
  fireEvent.click(await screen.findByRole('button', { name: 'Assess' }));
  fireEvent.change(view.container.querySelector('input[type="file"]'), {
    target: { files: [new File(['fixture'], 'lawn.jpg', { type: 'image/jpeg' })] },
  });
  fireEvent.click(await screen.findByRole('button', { name: /Analyze 1 Photo/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm Scores' }));
  await screen.findByText(message);
  const first = JSON.parse(fetch.mock.calls.find(([url]) => url.endsWith('lawn-assessment/confirm'))[1].body);
  expect(first.reviewedFindings[0]).toMatchObject({ keep: false, name: 'thinning turf' });
  fireEvent.click(screen.getByRole('button', { name: 'Confirm Scores' }));
  await waitFor(() => expect(fetch.mock.calls.filter(([url]) => url.endsWith('lawn-assessment/confirm'))).toHaveLength(2));
  const second = JSON.parse(fetch.mock.calls.filter(([url]) => url.endsWith('lawn-assessment/confirm')).at(-1)[1].body);
  expect(second.reviewedFindings[0]).toEqual({ finding_id: 'F1', keep: true, name: null, tech_note: 'Saved note' });
});

// Owner 2026-10-04: the technician takes photos, the AI reads them and the
// report is built. The evidence review is not on the Complete service screen;
// the default review (every finding kept) is still what Confirm sends.
it('does not show the evidence review while completing a visit, confirmed or not', async () => {
  visitAssessment = savedVisit();
  loadedAssessment = { ...assessment, confirmed_by_tech: true, observations: null };
  render(<CompletionPanel service={service} products={[]} onClose={() => {}} onSubmit={() => {}} />);
  await screen.findByText('Photos confirmed');
  expect(screen.queryByText('Visit evidence review')).toBeNull();
  expect(screen.queryByText('Photo quality')).toBeNull();
  expect(screen.queryByText('Photo findings')).toBeNull();
  expect(screen.queryByLabelText('Observation')).toBeNull();
  expect(screen.queryByRole('checkbox', { name: /^Keep / })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Add detail' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Confirm photos' })).toBeNull();
});

it('posts explicit empty observation edits and locks the field review after final confirmation', async () => {
  visitAssessment = savedVisit();
  confirmation = { success: true, confirmed: true, assessment: { ...assessment, observations: '', confirmed_by_tech: true }, visitAssessment };
  const view = render(<LawnAssessmentPanel />);
  fireEvent.click(await screen.findByRole('button', { name: 'Assess' }));
  fireEvent.change(view.container.querySelector('input[type="file"]'), {
    target: { files: [new File(['fixture'], 'lawn.jpg', { type: 'image/jpeg' })] },
  });
  fireEvent.click(await screen.findByRole('button', { name: /Analyze 1 Photo/ }));
  const observation = await screen.findByLabelText('Observation');
  fireEvent.change(observation, { target: { value: '' } });
  fireEvent.click(screen.getByRole('checkbox', { name: 'Keep Possible drought' }));
  fireEvent.change(screen.getByLabelText('Technician note for Possible drought'), { target: { value: 'Confirmed in field' } });
  fireEvent.click(screen.getByRole('button', { name: 'Remove technician detail 1' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm Scores' }));
  await screen.findByRole('button', { name: 'Done' });
  const sent = JSON.parse(fetch.mock.calls.find(([url]) => url.endsWith('lawn-assessment/confirm'))[1].body);
  expect(sent.observationEdit).toBe('');
  expect(sent.reviewedFindings[0]).toMatchObject({ keep: true, tech_note: 'Confirmed in field' });
  expect(sent.addedDetails).toEqual([]);
  expect(screen.getByLabelText('Observation').disabled).toBe(true);
  expect(screen.getByRole('checkbox', { name: 'Keep Possible drought' }).disabled).toBe(true);
});
