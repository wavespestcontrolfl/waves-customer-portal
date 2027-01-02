// @vitest-environment jsdom
// The builder's on/off boxes feed a price. Each one shows what the saved estimate holds and sends "YES" or "NO" (or the
// engine's true or false), the same as the No/Yes list it replaced. This file works on either control: it was first run
// on the lists, and `RECORD_YES_NO=<file>` writes every request of every start and pick for a comparison.
import '@testing-library/jest-dom/vitest';
import React from 'react';
import fs from 'node:fs';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import EstimateToolViewV2 from './EstimateToolViewV2';

const RECORD = process.env.RECORD_YES_NO;
const LABELS = {
  isCommercial: 'Commercial', hasPool: 'Pool', hasPoolCage: 'Pool cage', nearWater: 'Near water', isAfterHours: 'After hours',
  isRecurringCustomer: 'Recurring customer', stingConfined: 'Confined space', exclWaive: 'Waive Inspection ($75)?',
};
const RESULT = {
  recurring: { grandTotal: 50, monthlyTotal: 50, serviceCount: 1, services: [{ service: 'pest_control', name: 'Pest Control', mo: 50, annual: 600 }] },
  oneTime: { total: 99, items: [{ service: 'pest_initial', name: 'Initial', price: 99 }] }, results: {}, totals: { year1: 699, year2: 600, year2mo: 50 },
};
const INPUTS = {
  homeSqFt: '2000', lotSqFt: '6000', stories: '1', svcPest: true, svcMosquito: true, svcWasp: true, svcExclusion: true,
  exclStandardWireMesh: '2',
};
const source = (inputs) => ({
  id: 'qa-e', status: 'draft', editable: true, editVersion: 'v1', customerId: '', customerName: 'QA Member', customerPhone: '+19415550100',
  customerEmail: 'qa@example.invalid', address: '100 Example Court', propertyId: '', inputs,
  engineRequest: { profile: { homeSqFt: 2000, lotSqFt: 6000 }, selectedServices: ['PEST'], options: {} }, result: RESULT, token: 't',
});
const json = (body) => Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } }));

let sent;
beforeEach(() => { localStorage.setItem('waves_admin_token', 'qa-token'); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); sessionStorage.clear(); });

const isOn = (control) => (control.tagName === 'SELECT' ? control.value === 'YES' : control.getAttribute('aria-checked') === 'true');
function pick(key, on) {
  const control = screen.getByLabelText(LABELS[key]);
  if (isOn(control) === on) return; // a browser says nothing when the choice already shown is picked again
  if (control.tagName === 'SELECT') fireEvent.change(control, { target: { value: on ? 'YES' : 'NO' } });
  else fireEvent.click(control);
}

async function open(inputs, walkup) {
  sent = [];
  vi.stubGlobal('fetch', vi.fn((url, init) => {
    const path = String(url);
    if (init?.body) sent.push({ method: init.method, path, body: JSON.parse(init.body) });
    if (path.endsWith('/edit-source')) return json(source(inputs));
    if (path.includes('calculate-estimate')) return json(RESULT);
    if (path.includes('/discounts')) return json([]);
    if (['PUT', 'POST'].includes(init?.method)) return json({ id: 'qa-e', status: 'draft', editVersion: 'v2', token: 't' });
    return json({});
  }));
  const walkupScope = walkup ? { intakeId: 'i1', intake: { intakeId: 'i1', address: '100 Example Court' }, openWalkupSend: vi.fn() } : null;
  render(<MemoryRouter><EstimateToolViewV2 editEstimateId="qa-e" walkupScope={walkupScope} /></MemoryRouter>);
  await screen.findByDisplayValue('2000');
}

async function generateAndSave() {
  // A changed size, so an estimate nobody else touched can be priced again too.
  fireEvent.change(document.getElementById('estimate-homeSqFt'), { target: { value: '2100' } });
  if (RECORD) await new Promise((done) => { setTimeout(done, 1000); }); // the lawn size preview waits before it asks
  fireEvent.click(screen.getByRole('button', { name: /^(Generate|Generate Estimate|Regenerate)$/ }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled(), { timeout: 5000 });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(sent.some(({ method }) => method === 'PUT')).toBe(true), { timeout: 5000 });
  return {
    priced: sent.find(({ path }) => path.includes('calculate-estimate')).body,
    saved: sent.find(({ method }) => method === 'PUT').body.estimateData,
  };
}

if (RECORD) {
  const STARTS = { missing: undefined, no: 'NO', yes: 'YES', legacyTrue: true, blank: '' };
  const PICKS = { none: [], on: [true], off: [false], onOff: [true, false], offOn: [false, true] };
  const all = {};
  it('records every request', async () => {
    for (const walkup of [false, true]) for (const key of Object.keys(LABELS)) for (const [start, value] of Object.entries(STARTS)) for (const [name, picks] of Object.entries(PICKS)) {
      if (walkup && (key === 'exclWaive' || ['legacyTrue', 'blank'].includes(start))) continue;
      const inputs = { ...INPUTS, [key]: value };
      if (value === undefined) delete inputs[key];
      await open(inputs, walkup);
      const shown = isOn(screen.getByLabelText(LABELS[key]));
      for (const on of picks) pick(key, on);
      const shownAfter = isOn(screen.getByLabelText(LABELS[key]));
      await generateAndSave();
      all[[walkup ? 'technician' : 'office', key, start, name].join('|')] = { shown, shownAfter, sent: sent.map((x) => JSON.parse(JSON.stringify(x, (k, v) => (/clientDraftId|generatedAt|savedAt/.test(k) ? typeof v : v)))) };
      cleanup(); localStorage.setItem('waves_admin_token', 'qa-token'); sessionStorage.clear();
    }
    fs.writeFileSync(RECORD, JSON.stringify(all));
  }, 3000000);
}

// Where each one lands in the price request: [profile or options, name, value when on, value when off].
const ENGINE = {
  isCommercial: ['profile', 'isCommercial', true, false],
  hasPool: ['profile', 'pool', 'YES', 'NO'],
  hasPoolCage: ['profile', 'poolCage', 'YES', 'NO'],
  isAfterHours: ['options', 'afterHours', true, false],
  isRecurringCustomer: ['options', 'recurringCustomer', true, false],
  stingConfined: ['options', 'stingConfined', 'YES', 'NO'],
  exclWaive: ['options', 'exclWaiveInspection', true, false],
};
it.each(Object.keys(ENGINE).flatMap((key) => [[key, 'NO', true], [key, 'YES', false]]))('%s saved as %s shows that, and turned over sends the other (on: %s)', async (key, saved, on) => {
  const [part, name, whenOn, whenOff] = ENGINE[key];
  await open({ ...INPUTS, [key]: saved });
  expect(isOn(screen.getByLabelText(LABELS[key]))).toBe(!on);
  pick(key, on);
  expect(isOn(screen.getByLabelText(LABELS[key]))).toBe(on);
  const { priced, saved: body } = await generateAndSave();
  expect(priced[part][name]).toBe(on ? whenOn : whenOff);
  expect(body.engineRequest[part][name]).toBe(on ? whenOn : whenOff);
  expect(body.inputs[key]).toBe(on ? 'YES' : 'NO');
  expect(body.inputs._manualFields).toContain(key);
});

it('leaves a saved answer alone when nobody touches it', async () => {
  await open({ ...INPUTS, hasPool: 'YES', isAfterHours: 'YES', stingConfined: 'YES' });
  const { saved: body } = await generateAndSave();
  expect(body.inputs).toMatchObject({ hasPool: 'YES', isAfterHours: 'YES', stingConfined: 'YES', hasPoolCage: 'NO', isCommercial: 'NO', isRecurringCustomer: 'NO', exclWaive: 'NO' });
});

// "No" nobody picked follows what the property lookup saw (a dock, a canal). "No" a person picked overrules it. A switch
// cannot show that difference, so Near water stays a list.
it('keeps Near water a list, because a picked No and an unpicked No are priced apart', async () => {
  await open({ ...INPUTS, nearWater: 'NO' });
  expect(screen.getByLabelText('Near water').tagName).toBe('SELECT');
  expect((await generateAndSave()).priced.profile).toMatchObject({ nearWater: 'NO', nearWaterManualOverride: false });
  cleanup();
  await open({ ...INPUTS, nearWater: 'YES' });
  pick('nearWater', false);
  expect((await generateAndSave()).priced.profile).toMatchObject({ nearWater: 'NO', nearWaterManualOverride: true });
});
