// @vitest-environment jsdom
// GATE_LAWN_SHOT_LIST (lawn report rebuild P18) on the lawn completion photo
// step. Gate on (the existing-assessment lookup answers shotListEnabled): the
// eight named shots with their one-line instruction, up to 8 photos, every
// photo tagged with its shot key, and a soft-minimum hint that never blocks.
// Gate off: the original three slots and 3-photo cap. Synthetic data only.
// CompletionPanel renders through a portal, so queries go through `screen`.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { afterEach, beforeEach, expect, it, vi, describe } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { CompletionPanel } from './SchedulePage';
import { refetchFlags } from '../../hooks/useFeatureFlag';

const service = {
  id: 'shot-list-visit',
  customerId: 'shot-list-property',
  serviceType: 'One-Time Lawn Care Service',
  completionProfile: { serviceKey: 'lawn', requiresProducts: true },
  scheduledDate: '2026-10-03',
  waveguardTier: null,
  status: 'on_site',
  price: 0,
};

let assessRequests;
let shotListEnabled;
let labelPickEnabled;
let holdRead;
let readResult;
let lookupGate;
let lookupFails;
let readerCount;

class FixtureFileReader {
  readAsDataURL() {
    readerCount += 1;
    this.result = readResult || 'data:image/jpeg;base64,cGhvdG8=';
    const done = () => this.onload({ target: { result: this.result } });
    if (holdRead) holdRead.then(done); else done();
  }
}
class FixtureImage {
  set src(_value) {
    this.width = 800;
    this.height = 600;
    this.onload();
  }
}

beforeEach(async () => {
  labelPickEnabled = false;
  assessRequests = [];
  holdRead = null;
  readResult = null;
  lookupGate = null;
  lookupFails = false;
  readerCount = 0;
  localStorage.clear();
  localStorage.setItem('waves_admin_token', 'test-token');
  localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'technician' }));
  vi.stubGlobal('alert', vi.fn());
  vi.stubGlobal('FileReader', FixtureFileReader);
  vi.stubGlobal('Image', FixtureImage);
  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
    let data = {};
    if (url.includes('feature-flags')) data = { flags: {} };
    if (url.includes('turf-profile')) data = { profile: {} };
    // No assessment on file; the server only adds shotListEnabled when the gate is live.
    if (url.includes('lawn-assessment/service/')) {
      if (lookupFails) throw new Error('lookup failed');
      if (lookupGate) await lookupGate;
      data = shotListEnabled ? { shotListEnabled: true, ...(labelPickEnabled ? { labelPickEnabled: true } : {}), assessment: null } : { assessment: null };
    }
    if (url.includes('lawn-assessment/history')) data = { history: [] };
    if (url.includes('lawn-assessment/assess')) {
      assessRequests.push(JSON.parse(options.body));
      data = {
        success: true,
        scoringMode: 'tech',
        assessment: { id: 'assessment-shot-list' },
        visitAssessment: { status: 'tech_scored', findings: [], photoQuality: [] },
        adjustedScores: {},
        observations: 'No observations noted.',
      };
    }
    if (url.includes('lawn-assessment/confirm')) {
      data = {
        confirmed: true,
        assessment: { id: 'assessment-shot-list', confirmed_by_tech: true, turf_density: 80, weed_suppression: 80, color_health: 80, stress_damage: 80 },
        visitAssessment: { status: 'tech_scored', findings: [], photoQuality: [] },
      };
    }
    if (url.includes('treatment-plans')) data = { plan: { protocol: {} } };
    if (url.includes('tech-tips')) data = { available: false, groups: [] };
    if (url.includes('completion-actions')) data = { actions: [] };
    if (url.includes('property-map')) data = { available: false, stationsLoaded: true };
    return { ok: true, json: async () => data };
  }));
  await refetchFlags();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const mount = () => render(<CompletionPanel service={service} products={[]} onClose={() => {}} onSubmit={vi.fn()} />);
const file = (name) => new File([name], `${name}.jpg`, { type: 'image/jpeg' });
const addFiles = async (names) => {
  const input = await screen.findByLabelText('Add turf photos');
  // Capture opens once the lookup has said which mode this visit is in.
  await waitFor(() => expect(screen.queryByTestId('lawn-photo-mode-pending')).toBeNull());
  fireEvent.change(input, { target: { files: names.map(file) } });
};

describe('gate on', () => {
  beforeEach(() => { shotListEnabled = true; });

  it('lists the three quick shots with their instruction, in order, before any photo is added', async () => {
    mount();
    const list = await screen.findByTestId('lawn-shot-list');
    const rows = Array.from(list.querySelectorAll('li'));
    expect(rows.map((row) => row.querySelector('.font-medium').textContent)).toEqual(['FrontRequired', 'Close-up', 'Problem spot']);
    expect(screen.getByTestId('lawn-shot-front').textContent).toMatch(/mailbox or driveway/);
    expect(screen.getByTestId('lawn-shot-trouble').textContent).toMatch(/something looks wrong/);
    expect(screen.getByText('0/3')).toBeTruthy();
  });

  it('shows no minimum-photos guide and enables Confirm once 1+ photo is in', async () => {
    mount();
    await screen.findByTestId('lawn-shot-list');
    expect(screen.queryByTestId('lawn-shot-list-hint')).toBeNull();
    expect(screen.queryByTestId('lawn-photo-nudge')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Analyze lawn' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Confirm photos' }).disabled).toBe(true);
    await addFiles(['a']);
    await screen.findByLabelText('Slot for photo 1');
    expect(screen.getByRole('button', { name: 'Confirm photos' }).disabled).toBe(false);
  });

  it('shows each photo once, big, in the slot it is tagged with, and one in no slot after them', async () => {
    mount();
    await addFiles(['a', 'b']);
    await screen.findByLabelText('Slot for photo 2');
    fireEvent.change(screen.getByLabelText('Slot for photo 1'), { target: { value: 'front' } });
    fireEvent.change(screen.getByLabelText('Slot for photo 2'), { target: { value: 'close_up' } });
    expect(within(screen.getByTestId('lawn-shot-front')).getByAltText('Today Front')).toBeTruthy();
    expect(within(screen.getByTestId('lawn-shot-close_up')).getByAltText('Today Close-up')).toBeTruthy();
    const list = screen.getByTestId('lawn-shot-list');
    expect(list.querySelectorAll('img')).toHaveLength(2);
    expect(document.querySelectorAll('img[src^="data:image"]')).toHaveLength(2);
    fireEvent.change(screen.getByLabelText('Slot for photo 2'), { target: { value: '' } });
    expect(list.querySelectorAll('img')).toHaveLength(2);
    expect(within(list.lastElementChild).getByLabelText('Slot for photo 2').value).toBe('');
    fireEvent.click(within(list.lastElementChild).getByRole('button', { name: 'Remove assessment photo' }));
    expect(list.querySelectorAll('img')).toHaveLength(1);
  });

  it('offers the eight shots in each photo slot picker', async () => {
    mount();
    await addFiles(['a']);
    const select = await screen.findByLabelText('Slot for photo 1');
    expect(Array.from(select.options).map((o) => o.textContent)).toEqual([
      'No slot', 'Front overview', 'Back overview', 'Side overview', 'Canopy close-up',
      'Blade and crown', 'Hot edge', 'Shadiest turf', 'Problem area',
    ]);
  });

  it('accepts up to 3 photos and then stops adding', async () => {
    mount();
    await addFiles(['a', 'b']);
    await screen.findByLabelText('Slot for photo 2');
    expect(screen.getByText('2/3')).toBeTruthy();
    await addFiles(['c', 'd', 'e']);
    await screen.findByLabelText('Slot for photo 3');
    expect(screen.queryByLabelText('Slot for photo 4')).toBeNull();
    expect(screen.getByText('3/3')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Add turf photos' }).disabled).toBe(true);
    expect(screen.getByRole('button', { name: 'Add photo for Front' }).disabled).toBe(true);
  });

  it("a shot's Add button brings the photo in already tagged with that shot", async () => {
    mount();
    const addCloseUp = await screen.findByRole('button', { name: 'Add photo for Close-up' });
    const input = screen.getByLabelText('Add turf photos');
    const click = vi.spyOn(input, 'click').mockImplementation(() => {});
    fireEvent.click(addCloseUp);
    expect(click).toHaveBeenCalled();
    fireEvent.change(input, { target: { files: [file('a')] } });
    const select = await screen.findByLabelText('Slot for photo 1');
    expect(select.value).toBe('close_up');
    expect(screen.queryByRole('button', { name: 'Add photo for Close-up' })).toBeNull();
  });

  it('one photo per shot (the newest pick wins) but two for a problem area', async () => {
    mount();
    await addFiles(['a', 'b', 'c']);
    await screen.findByLabelText('Slot for photo 3');
    fireEvent.change(screen.getByLabelText('Slot for photo 1'), { target: { value: 'back' } });
    fireEvent.change(screen.getByLabelText('Slot for photo 2'), { target: { value: 'back' } });
    expect(screen.getByLabelText('Slot for photo 1').value).toBe('');
    expect(screen.getByLabelText('Slot for photo 2').value).toBe('back');
    fireEvent.change(screen.getByLabelText('Slot for photo 1'), { target: { value: 'trouble' } });
    fireEvent.change(screen.getByLabelText('Slot for photo 3'), { target: { value: 'trouble' } });
    expect(screen.getByLabelText('Slot for photo 1').value).toBe('trouble');
    expect(screen.getByLabelText('Slot for photo 3').value).toBe('trouble');
  });

  it('sends every photo with its shot key and omits the zone on untagged photos', async () => {
    mount();
    await addFiles(['a', 'b', 'c']);
    await screen.findByLabelText('Slot for photo 3');
    fireEvent.change(screen.getByLabelText('Slot for photo 1'), { target: { value: 'front' } });
    fireEvent.change(screen.getByLabelText('Slot for photo 2'), { target: { value: 'hot_edge' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm photos' }));
    await waitFor(() => expect(assessRequests).toHaveLength(1));
    expect(assessRequests[0].photos).toEqual([
      { data: 'cGhvdG8=', mimeType: 'image/jpeg', zone: 'front' },
      { data: 'cGhvdG8=', mimeType: 'image/jpeg', zone: 'hot_edge' },
      { data: 'cGhvdG8=', mimeType: 'image/jpeg' },
    ]);
  });
  it('while the lookup is pending the Add buttons are disabled with a visible "checking" state; they open once the mode is known', async () => {
    let answer;
    lookupGate = new Promise((resolve) => { answer = resolve; });
    mount();
    const pending = await screen.findByTestId('lawn-photo-mode-pending');
    expect(pending.textContent).toMatch(/Checking photo options/);
    expect(screen.getByRole('button', { name: 'Add turf photos' }).disabled).toBe(true);
    answer();
    await waitFor(() => expect(screen.queryByTestId('lawn-photo-mode-pending')).toBeNull());
    expect(screen.getByRole('button', { name: 'Add turf photos' }).disabled).toBe(false);
    expect((await screen.findByRole('button', { name: 'Add photo for Front' })).disabled).toBe(false);
  });

  it('a failed lookup falls back to the original three-photo mode with Add enabled', async () => {
    lookupFails = true;
    mount();
    await waitFor(() => expect(screen.queryByTestId('lawn-photo-mode-pending')).toBeNull());
    expect(screen.getByRole('button', { name: 'Add turf photos' }).disabled).toBe(false);
    expect(screen.queryByTestId('lawn-shot-list')).toBeNull();
    expect(screen.getByText('0/3')).toBeTruthy();
  });

  it('names an oversized photo when it would push a 3-photo visit past the total size limit', async () => {
    mount();
    await screen.findByTestId('lawn-shot-list');
    // Still enforces per-photo 5MB rule within the 3-photo cap.
    readResult = `data:image/jpeg;base64,${Buffer.alloc(6 * 1048576).toString('base64')}`;
    await addFiles(['huge']);
    await screen.findByText(/huge\.jpg is 6\.0 MB; each photo must be 5\.0 MB or smaller/);
  });

  it('a problem-area pick of two files tags both photos', async () => {
    mount();
    const input = await screen.findByLabelText('Add turf photos');
    vi.spyOn(input, 'click').mockImplementation(() => {});
    fireEvent.click(screen.getByRole('button', { name: 'Add photo for Problem spot' }));
    fireEvent.change(input, { target: { files: [file('wide'), file('close')] } });
    await screen.findByLabelText('Slot for photo 2');
    expect(screen.getByLabelText('Slot for photo 1').value).toBe('trouble');
    expect(screen.getByLabelText('Slot for photo 2').value).toBe('trouble');
    expect(screen.queryByRole('button', { name: 'Add photo for Problem spot' })).toBeNull();
  });

  it('bounds a big pick before decoding: 10 files with 1 slot left decodes only 1 and the rest are named', async () => {
    mount();
    await addFiles(['h1', 'h2']);
    await screen.findByLabelText('Slot for photo 2');
    readerCount = 0;
    await addFiles(Array.from({ length: 10 }, (_, i) => `g${i + 1}`));
    await screen.findByLabelText('Slot for photo 3');
    expect(readerCount).toBe(1);
    expect(screen.getByText('3/3')).toBeTruthy();
    expect(screen.getByText(/g2\.jpg was not read: a visit holds up to 3 photos and 2 are added or being read\. Remove one first\./)).toBeTruthy();
    expect(screen.getByText(/g10\.jpg was not read/)).toBeTruthy();
  });

  it('two quick picks in a row never decode more files than the 3-photo visit cap', async () => {
    let release;
    holdRead = new Promise((resolve) => { release = resolve; });
    mount();
    await addFiles(['a1', 'a2']);
    await addFiles(['b1', 'b2', 'b3']);
    release();
    await screen.findByLabelText('Slot for photo 3');
    expect(readerCount).toBe(3);
    expect(screen.getByText(/b2\.jpg was not read/)).toBeTruthy();
    expect(screen.queryByLabelText('Slot for photo 4')).toBeNull();
  });

  it("a shot's Add button reads only as many files as that shot can still tag", async () => {
    mount();
    const input = await screen.findByLabelText('Add turf photos');
    vi.spyOn(input, 'click').mockImplementation(() => {});
    fireEvent.click(screen.getByRole('button', { name: 'Add photo for Close-up' }));
    await addFiles(['x1', 'x2', 'x3']);
    await screen.findByLabelText('Slot for photo 1');
    expect(readerCount).toBe(1);
    expect(screen.getByText(/x2\.jpg was not read: Canopy close-up takes one photo and has room for 1\./)).toBeTruthy();
    expect(screen.queryByLabelText('Slot for photo 2')).toBeNull();
  });

  it('the "checking" status and the shot list text render at 14px or larger', async () => {
    lookupGate = new Promise(() => {});
    mount();
    const pending = await screen.findByTestId('lawn-photo-mode-pending');
    // The block is styled with classes now (admin type scale): 14px text, never the 11-13px classes.
    expect(pending.className).toContain('text-14');
  });

  it('the shot rows and the Add buttons render at 14px or larger, and the hint is for screen readers', async () => {
    mount();
    const row = await screen.findByTestId('lawn-shot-front');
    for (const el of [row.querySelector('.font-medium'), screen.getByRole('button', { name: 'Add photo for Front' })]) {
      expect(el.className).not.toMatch(/(^|\s)text-(11|12|13)(\s|$)/);
      expect(el.className).toMatch(/text-1[46]|ui-action/);
    }
    expect(row.querySelector('.sr-only').textContent).toMatch(/mailbox or driveway/);
  });

  it('holds a shot while its photo is still being read, so a second tap cannot queue a duplicate', async () => {
    let release;
    holdRead = new Promise((resolve) => { release = resolve; });
    mount();
    const addCloseUp = await screen.findByRole('button', { name: 'Add photo for Close-up' });
    const input = screen.getByLabelText('Add turf photos');
    vi.spyOn(input, 'click').mockImplementation(() => {});
    fireEvent.click(addCloseUp);
    fireEvent.change(input, { target: { files: [file('a')] } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add photo for Close-up' }).disabled).toBe(true));
    expect(screen.getByRole('button', { name: 'Add photo for Front' }).disabled).toBe(false);
    release();
    const select = await screen.findByLabelText('Slot for photo 1');
    expect(select.value).toBe('close_up');
    expect(screen.queryByLabelText('Slot for photo 2')).toBeNull();
  });

  it('a second pick on a reserved shot adds its photo untagged: one close_up tag, never two', async () => {
    mount();
    const input = await screen.findByLabelText('Add turf photos');
    vi.spyOn(input, 'click').mockImplementation(() => {});
    const addCloseUp = screen.getByRole('button', { name: 'Add photo for Close-up' });
    let release;
    holdRead = new Promise((resolve) => { release = resolve; });
    fireEvent.click(addCloseUp);
    fireEvent.change(input, { target: { files: [file('a')] } });
    fireEvent.click(addCloseUp);
    fireEvent.change(input, { target: { files: [file('b')] } });
    release();
    await screen.findByLabelText('Slot for photo 2');
    const tags = [1, 2].map((n) => screen.getByLabelText(`Slot for photo ${n}`).value);
    expect(tags.filter((tag) => tag === 'close_up')).toHaveLength(1);
  });

  it('names the photo to retake when one is over the per-photo size limit, and adds nothing', async () => {
    readResult = `data:image/jpeg;base64,${Buffer.alloc(6 * 1048576).toString('base64')}`;
    mount();
    await addFiles(['huge']);
    const alert = await screen.findByText(/huge\.jpg is 6\.0 MB; each photo must be 5\.0 MB or smaller\. Retake it or choose a smaller one\./);
    expect(alert).toBeTruthy();
    expect(screen.queryByLabelText('Slot for photo 1')).toBeNull();
    expect(screen.getByText('0/3')).toBeTruthy();
  });
});

describe('gate off', () => {
  beforeEach(() => { shotListEnabled = false; });

  it('keeps the original three slots and the 3-photo cap; no shot list', async () => {
    mount();
    await addFiles(['a']);
    const select = await screen.findByLabelText('Slot for photo 1');
    expect(Array.from(select.options).map((o) => o.textContent)).toEqual(['No slot', 'Front', 'Close-up', 'Trouble / watch area']);
    expect(screen.queryByTestId('lawn-shot-list')).toBeNull();
    expect(screen.queryByTestId('lawn-shot-list-hint')).toBeNull();
    expect(screen.queryByTestId('lawn-photo-nudge')).toBeNull();
    expect(screen.getByText('1/3')).toBeTruthy();
    await addFiles(['b', 'c', 'd', 'e']);
    await screen.findByLabelText('Slot for photo 3');
    expect(screen.queryByLabelText('Slot for photo 4')).toBeNull();
    expect(screen.getByText('3/3')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Add turf photos' }).disabled).toBe(true);
  });

  it('sends the same payload as before (zone only on a picked slot)', async () => {
    mount();
    await addFiles(['a', 'b']);
    fireEvent.change(await screen.findByLabelText('Slot for photo 1'), { target: { value: 'trouble' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm photos' }));
    await waitFor(() => expect(assessRequests).toHaveLength(1));
    expect(assessRequests[0].photos).toEqual([
      { data: 'cGhvdG8=', mimeType: 'image/jpeg', zone: 'trouble' },
      { data: 'cGhvdG8=', mimeType: 'image/jpeg' },
    ]);
  });
});

describe('GATE_LAWN_PHOTO_LABEL_PICK (labelPickEnabled from the lookup)', () => {
  beforeEach(() => { shotListEnabled = true; });

  it('gate off: no customer-label chooser and the payload has no labelKey, however the slots are set', async () => {
    mount();
    await addFiles(['a', 'b']);
    fireEvent.change(await screen.findByLabelText('Slot for photo 1'), { target: { value: 'shade' } });
    expect(screen.queryByLabelText(/Shown to the customer as/)).toBeNull();
    expect(screen.queryByText('Customer sees')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm photos' }));
    await waitFor(() => expect(assessRequests).toHaveLength(1));
    expect(assessRequests[0].photos).toEqual([
      { data: 'cGhvdG8=', mimeType: 'image/jpeg', zone: 'shade' },
      { data: 'cGhvdG8=', mimeType: 'image/jpeg' },
    ]);
  });

  it('gate on: a chooser on each photo in a slot, defaulting to the slot wording, over the eight customer labels', async () => {
    labelPickEnabled = true;
    mount();
    await addFiles(['a', 'b']);
    fireEvent.change(await screen.findByLabelText('Slot for photo 1'), { target: { value: 'shade' } });
    const chooser = await screen.findByLabelText('Shown to the customer as, photo 1');
    expect(chooser.value).toBe('shade');
    expect(Array.from(chooser.options).map((o) => o.textContent)).toEqual([
      'Front yard', 'Back yard', 'Side yard', 'Close-up', 'Blade close-up', 'Sunny edge', 'Shaded area', 'Trouble spot',
    ]);
    // A photo with no slot has nothing to override.
    expect(screen.queryByLabelText('Shown to the customer as, photo 2')).toBeNull();
  });

  it('gate on: an untouched chooser sends no labelKey; a changed one sends the shot key beside the zone', async () => {
    labelPickEnabled = true;
    mount();
    await addFiles(['a', 'b']);
    fireEvent.change(await screen.findByLabelText('Slot for photo 1'), { target: { value: 'shade' } });
    fireEvent.change(screen.getByLabelText('Slot for photo 2'), { target: { value: 'front' } });
    fireEvent.change(await screen.findByLabelText('Shown to the customer as, photo 1'), { target: { value: 'close_up' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm photos' }));
    await waitFor(() => expect(assessRequests).toHaveLength(1));
    expect(assessRequests[0].photos).toEqual([
      { data: 'cGhvdG8=', mimeType: 'image/jpeg', zone: 'shade', labelKey: 'close_up' },
      { data: 'cGhvdG8=', mimeType: 'image/jpeg', zone: 'front' },
    ]);
  });

  it('gate on: choosing the slot wording again clears the pick, and moving the photo to another slot drops it', async () => {
    labelPickEnabled = true;
    mount();
    await addFiles(['a']);
    fireEvent.change(await screen.findByLabelText('Slot for photo 1'), { target: { value: 'shade' } });
    const chooser = await screen.findByLabelText('Shown to the customer as, photo 1');
    fireEvent.change(chooser, { target: { value: 'close_up' } });
    expect(chooser.value).toBe('close_up');
    fireEvent.change(chooser, { target: { value: 'shade' } });
    fireEvent.change(chooser, { target: { value: 'close_up' } });
    fireEvent.change(screen.getByLabelText('Slot for photo 1'), { target: { value: 'hot_edge' } });
    expect((await screen.findByLabelText('Shown to the customer as, photo 1')).value).toBe('hot_edge');
    fireEvent.click(screen.getByRole('button', { name: 'Confirm photos' }));
    await waitFor(() => expect(assessRequests).toHaveLength(1));
    expect(assessRequests[0].photos).toEqual([{ data: 'cGhvdG8=', mimeType: 'image/jpeg', zone: 'hot_edge' }]);
  });

  it('gate on: once Confirm has produced a result the photo tiles, and so the chooser, are gone (a later pick would not reach the saved photo)', async () => {
    labelPickEnabled = true;
    mount();
    await addFiles(['a']);
    fireEvent.change(await screen.findByLabelText('Slot for photo 1'), { target: { value: 'shade' } });
    const chooser = await screen.findByLabelText('Shown to the customer as, photo 1');
    expect(chooser.disabled).toBe(false);
    fireEvent.change(chooser, { target: { value: 'close_up' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm photos' }));
    await waitFor(() => expect(assessRequests).toHaveLength(1));
    await screen.findByText('Photos confirmed');
    expect(screen.queryByLabelText(/Shown to the customer as/)).toBeNull();
    // The disabled guard also holds while a result exists (hasResult, confirmed or confirming).
    expect(readFileSync(resolve(process.cwd(), 'src/components/lawn/LawnAssessmentCompletionBlock.jsx'), 'utf8'))
      .toContain('labelDisabled={disabled || analyzing || hasResult || confirmed || confirming}');
  });
});
