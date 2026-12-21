import { within } from '@testing-library/react';
// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import CommercialProposalPage from './CommercialProposalPage';

const fixture = {
  bidToolsEnabled: true,
  estimate: { id: 'synthetic-proposal', status: 'draft', editVersion: 'loaded-version', customerName: 'Synthetic Office', customerEmail: 'office@example.invalid', customerPhone: '+19415550100' },
  proposal: { enabled: true, buildingUse: 'nonresidential', title: 'Synthetic proposal', buildings: [{ name: 'Office', lineItems: [{ description: 'Quarterly service', quantity: 1, unitPrice: 100, frequency: 'quarterly', taxable: false }] }] },
};
let saved; let previewVersion; let failSave; let calls; let interloperAfterSave; let duringSave; let duringBidBlob; let holdNextGet;
beforeEach(() => {
  saved = structuredClone(fixture); previewVersion = 'loaded-version'; failSave = false; calls = []; interloperAfterSave = false; duringSave = null; duringBidBlob = null; holdNextGet = null;
  localStorage.setItem('waves_admin_token', 'synthetic-token');
  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
    calls.push({ url: String(url), ...options });
    let data; let status = 200;
    if (String(url).endsWith('/send-preview')) data = {
      ...saved.estimate, editVersion: previewVersion, updatedAt: '2026-01-01T12:00:00Z',
      previewPath: '/estimate/synthetic?adminPreview=1', messageVersion: 'message-version',
      messages: { sms: 'Synthetic proposal link', email: { subject: 'Synthetic proposal', text: 'Review the proposal PDF.' } },
    };
    else if (String(url).endsWith('/send')) data = { channels: { email: { ok: true, real: true } } };
    else if (options.method === 'PUT') {
      if (duringSave) { const fn = duringSave; duringSave = null; fn(); }
      if (failSave) { status = 409; data = { error: 'Proposal changed; reload.' }; }
      else {
        saved.proposal = JSON.parse(options.body).proposal; saved.projectCosting = JSON.parse(options.body).projectCosting;
        saved.estimate.editVersion = 'saved-version'; previewVersion = 'saved-version';
        data = { editVersion: 'saved-version' };
        if (interloperAfterSave) { saved.proposal = { ...saved.proposal, title: 'Interloper edit' }; saved.estimate.editVersion = 'interloper-version'; previewVersion = 'interloper-version'; }
      }
    } else {
      // A test can hold one proposal read open (the post-send reload) until it releases it.
      if (holdNextGet && String(url).endsWith('/proposal')) { const hold = holdNextGet; holdNextGet = null; await hold(); }
      data = saved;
    }
    return { ok: status < 400, status, json: async () => structuredClone(data), blob: async () => { if (String(url).endsWith('/bid-form.pdf')) duringBidBlob?.(); return new Blob(['%PDF-']); }, clone() { return this; } };
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });
const mount = () => render(<MemoryRouter initialEntries={['/estimates/synthetic-proposal/proposal']}><Routes><Route path="/estimates/:estimateId/proposal" element={<CommercialProposalPage />} /></Routes></MemoryRouter>);
const openBidTools = () => fireEvent.click(screen.getByRole('switch', { name: 'Bid tools' }));
const bidFormExport = async () => {
  mount();
  await screen.findByDisplayValue('Synthetic proposal');
  openBidTools();
  fireEvent.change(screen.getByLabelText('Original PDF'), { target: { files: [new File(['%PDF-'], 'original.pdf', { type: 'application/pdf' })] } });
  fireEvent.change(screen.getByLabelText('Form row for Quarterly service'), { target: { value: 'application' } });
  vi.stubGlobal('URL', { ...URL, createObjectURL: () => 'blob:synthetic', revokeObjectURL: () => {} });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  fireEvent.click(screen.getByRole('button', { name: 'Download filled bid form' }));
};

it('exports the bid form with the row mapping captured at the click after a clean save', async () => {
  await bidFormExport();
  await waitFor(() => expect(calls.some((call) => call.url.endsWith('/bid-form.pdf'))).toBe(true));
  const options = JSON.parse(calls.find((call) => call.url.endsWith('/bid-form.pdf')).body.get('options'));
  expect(options.template).toBe('north_port_pr27_02');
  expect(options.expectedEditVersion).toBe('saved-version');
  expect(Object.values(options.mapping)).toEqual(['application']);
});

it('refuses the export when a proposal edit lands while the pre-export save is in flight (GH codex P2 r6 on #4270)', async () => {
  duringSave = () => fireEvent.change(screen.getByDisplayValue('Synthetic proposal'), { target: { value: 'Edited mid-save' } });
  await bidFormExport();
  await screen.findByRole('alert');
  expect(screen.getByRole('alert')).toHaveTextContent('The proposal changed while the form was being prepared');
  expect(calls.some((call) => call.url.endsWith('/bid-form.pdf'))).toBe(false);
  expect(calls.filter((call) => call.method === 'PUT').length).toBeGreaterThanOrEqual(2);
});

it('rejects the generated bid when prices change while its response body is downloading', async () => {
  duringBidBlob = () => fireEvent.change(screen.getByLabelText('Unit price', { exact: true }), { target: { value: '200' } });
  await bidFormExport();
  expect(await screen.findByRole('alert')).toHaveTextContent('The proposal changed while the form was being prepared');
  expect(screen.getByLabelText('Unit price', { exact: true })).toHaveValue(200);
  expect(HTMLAnchorElement.prototype.click).not.toHaveBeenCalled();
});

it('Download PDF saves a named file from an anchor click and opens no window', async () => {
  saved.estimate.estimateSlug = 'EST-2026-0001';
  mount();
  await screen.findByDisplayValue('Synthetic proposal');
  const open = vi.spyOn(window, 'open').mockImplementation(() => null);
  const revoke = vi.fn();
  vi.stubGlobal('URL', { ...URL, createObjectURL: () => 'blob:synthetic-proposal', revokeObjectURL: revoke });
  const clicked = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click() { clicked.push({ download: this.download, href: this.href }); });
  fireEvent.click(screen.getByRole('button', { name: /Download PDF/ }));
  await waitFor(() => expect(clicked).toHaveLength(1));
  expect(clicked[0]).toEqual({ download: 'Waves-Proposal-EST-2026-0001.pdf', href: 'blob:synthetic-proposal' });
  expect(open).not.toHaveBeenCalled();
  // the save-before-download step ran first, then the PDF fetch with the staff token
  const order = calls.map((call) => (call.method === 'PUT' ? 'save' : call.url.endsWith('/proposal.pdf') ? 'pdf' : null)).filter(Boolean);
  expect(order).toEqual(['save', 'pdf']);
  expect(calls.find((call) => call.url.endsWith('/proposal.pdf')).headers.Authorization).toBe('Bearer synthetic-token');
  expect(document.querySelector('a[download]')).toBeNull();
});

it('Download PDF falls back to a short id when the estimate has no number, and shows a failed download', async () => {
  mount();
  await screen.findByDisplayValue('Synthetic proposal');
  vi.stubGlobal('URL', { ...URL, createObjectURL: () => 'blob:synthetic', revokeObjectURL: () => {} });
  const clicked = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click() { clicked.push(this.download); });
  fireEvent.click(screen.getByRole('button', { name: /Download PDF/ }));
  await waitFor(() => expect(clicked).toEqual(['Waves-Proposal-syntheti.pdf']));
});

it('Download PDF shows the error and saves nothing when the PDF request fails', async () => {
  mount();
  await screen.findByDisplayValue('Synthetic proposal');
  const base = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => (String(url).endsWith('/proposal.pdf')
    ? { ok: false, status: 503, json: async () => ({}), blob: async () => new Blob([]) }
    : base(url, options))));
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  fireEvent.click(screen.getByRole('button', { name: /Download PDF/ }));
  expect(await screen.findByText('Could not generate PDF (503)')).toBeInTheDocument();
  expect(HTMLAnchorElement.prototype.click).not.toHaveBeenCalled();
});

it('hides bid controls while disabled and omits fields that an older editor cannot edit', async () => {
  saved.bidToolsEnabled = false;
  mount(); await screen.findByDisplayValue('Synthetic proposal');
  expect(screen.queryByLabelText('Quantity unit')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Add project cost' })).toBeNull();
  expect(screen.queryByLabelText(/Valid through \(Eastern time\)/)).toBeNull();
  fireEvent.change(screen.getByDisplayValue('Synthetic proposal'), { target: { value: 'Ordinary edit' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save proposal' }));
  await screen.findByRole('button', { name: 'Saved' });
  const payload = JSON.parse(calls.find((call) => call.method === 'PUT').body);
  expect(payload).not.toHaveProperty('projectCosting');
  expect(payload.proposal).not.toHaveProperty('validThrough');
});

it('preserves decimal quantities, units, unit rates, validity and private cost inputs through save/reload', async () => {
  mount();
  await screen.findByDisplayValue('Synthetic proposal');
  openBidTools();
  fireEvent.change(screen.getByLabelText('Quantity', { exact: true }), { target: { value: '25.8' } });
  fireEvent.change(screen.getByLabelText('Quantity unit'), { target: { value: 'acre' } });
  fireEvent.change(screen.getByLabelText('Unit price', { exact: true }), { target: { value: '0.0755' } });
  fireEvent.change(screen.getByLabelText(/Valid through \(Eastern time\)/), { target: { value: '2026-12-21' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add project cost' }));
  fireEvent.change(screen.getByLabelText('Cost description'), { target: { value: 'Private crew hours' } });
  fireEvent.change(screen.getByLabelText('Cost quantity', { exact: true }), { target: { value: '40' } });
  fireEvent.change(screen.getByLabelText('Cost per unit'), { target: { value: '35' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save proposal' }));
  await screen.findByRole('button', { name: 'Saved' });
  const payload = JSON.parse(calls.find((call) => call.method === 'PUT').body);
  expect(payload.proposal.buildings[0].lineItems[0]).toMatchObject({ quantity: '25.8', unit: 'acre', unitPrice: '0.0755' });
  expect(payload.proposal.validThrough).toBe('2026-12-21');
  expect(payload.projectCosting.rows[0]).toMatchObject({ quantity: '40', unitCost: '35', description: 'Private crew hours' });
  expect(JSON.stringify(payload.proposal)).not.toContain('Private crew hours');
  expect(screen.getByLabelText('Quantity', { exact: true })).toHaveValue(25.8);
  expect(screen.getByLabelText('Cost description')).toHaveValue('Private crew hours');
});

it('keeps saved bid details visible but read-only after the gate is disabled', async () => {
  saved.bidToolsEnabled = false;
  saved.proposal.validThrough = '2099-12-21';
  Object.assign(saved.proposal.buildings[0].lineItems[0], { id: 'saved-line', unit: 'acre', quantity: 25.8, unitPrice: 0.0755 });
  saved.projectCosting = { revenueYears: 1, rows: [{ category: 'labor', phase: 'Phase A', description: 'Private crew hours', quantity: 40, unit: 'hour', unitCost: 35, occurrences: 1 }] };
  mount(); await screen.findByDisplayValue('Synthetic proposal');
  expect(screen.getByLabelText('Quantity unit')).toBeDisabled();
  expect(screen.getByLabelText('Quantity unit')).toHaveValue('acre');
  expect(screen.getByLabelText(/Valid through \(Eastern time\)/)).toBeDisabled();
  expect(screen.getByLabelText('Cost description')).toBeDisabled();
  fireEvent.change(screen.getByDisplayValue('Synthetic proposal'), { target: { value: 'Ordinary bid title edit' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save proposal' }));
  await screen.findByRole('button', { name: 'Saved' });
  const payload = JSON.parse(calls.find((call) => call.method === 'PUT').body);
  expect(payload.proposal.buildings[0].lineItems[0]).toMatchObject({ unit: 'acre', quantity: 25.8, unitPrice: 0.0755 });
  expect(payload).not.toHaveProperty('projectCosting');
  expect(payload.proposal).not.toHaveProperty('validThrough');
});

it('saves edits before review and sends only the explicitly reviewed channel/version', async () => {
  mount();
  fireEvent.change(await screen.findByDisplayValue('Synthetic proposal'), { target: { value: 'Revised proposal' } });
  fireEvent.click(screen.getByRole('button', { name: 'Review and send' }));
  await screen.findByRole('dialog');
  fireEvent.click(await screen.findByLabelText('Email'));
  expect(calls.filter((call) => call.url.endsWith('/send'))).toHaveLength(0);
  expect(calls.findIndex((call) => call.method === 'PUT')).toBeLessThan(calls.findIndex((call) => call.url.endsWith('/send-preview')));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm send' }));
  await screen.findByText(/provider accepted; delivery not confirmed/);
  const sends = calls.filter((call) => call.url.endsWith('/send'));
  expect(sends).toHaveLength(1);
  expect(JSON.parse(sends[0].body)).toMatchObject({ sendMethod: 'email', expectedEditVersion: 'saved-version', messageVersion: 'message-version' });
});

// Pipeline audit 10-30, item 3: the reload after a send replaces the whole form and clears Unsaved changes, so the
// fields stay read-only until it lands; nothing typed meanwhile can be wiped without a trace.
it('keeps the form read-only while the reload after a send runs, then opens it again', async () => {
  mount();
  await screen.findByDisplayValue('Synthetic proposal');
  fireEvent.click(screen.getByRole('button', { name: 'Review and send' }));
  fireEvent.click(await screen.findByLabelText('Email'));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm send' }));
  await screen.findByText(/provider accepted; delivery not confirmed/);
  let release; let reloading = false;
  holdNextGet = () => new Promise((resolve) => { reloading = true; release = resolve; });
  fireEvent.click(screen.getByRole('button', { name: 'Done' }));
  await waitFor(() => expect(reloading).toBe(true));
  expect(screen.getByDisplayValue('Synthetic proposal')).toBeDisabled();
  expect(screen.getByLabelText('Additional terms')).toBeDisabled();
  release();
  await waitFor(() => expect(screen.getByDisplayValue('Synthetic proposal')).toBeEnabled());
  expect(screen.getByLabelText('Additional terms')).toBeEnabled();
});

it('keeps a changed saved offer blocked and cancel sends nothing', async () => {
  // Authored terms: a proposal with none opens prefilled and unsaved, and review would save it first.
  saved.proposal.commercialTerms = { initialTermMonths: 12 };
  mount(); await screen.findByDisplayValue('Synthetic proposal'); previewVersion = 'concurrent-version';
  fireEvent.click(screen.getByRole('button', { name: 'Review and send' }));
  fireEvent.click(await screen.findByLabelText('Email'));
  expect(screen.getByRole('button', { name: 'Confirm send' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(calls.filter((call) => call.url.endsWith('/send'))).toHaveLength(0);
});

it('retains edits and never opens delivery review after a failed save', async () => {
  mount(); failSave = true;
  fireEvent.change(await screen.findByDisplayValue('Synthetic proposal'), { target: { value: 'Unsaved proposal' } });
  fireEvent.click(screen.getByRole('button', { name: 'Review and send' }));
  await screen.findByText('Proposal changed; reload.');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Review and send' })).toBeEnabled());
  expect(screen.getByDisplayValue('Unsaved proposal')).toBeInTheDocument();
  expect(calls.some((call) => /\/send(?:-preview)?$/.test(call.url))).toBe(false);
});

it('keys the next save on the version its PUT committed and refuses to adopt a concurrent save from the reload', async () => {
  interloperAfterSave = true;
  mount(); await screen.findByDisplayValue('Synthetic proposal');
  fireEvent.change(screen.getByDisplayValue('Synthetic proposal'), { target: { value: 'My edit' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save proposal' }));
  await screen.findByText(/changed by another editor right after your save/);
  expect(screen.queryByRole('button', { name: 'Saved' })).toBeNull();
  // The form keeps the operator's text; the interloper's content was not silently swapped in.
  expect(screen.getByDisplayValue('My edit')).toBeInTheDocument();
  // A retry carries the version THIS editor committed, so the server's stale check sees the interloper.
  interloperAfterSave = false; failSave = true;
  fireEvent.click(screen.getByRole('button', { name: 'Save proposal' }));
  await screen.findByText('Proposal changed; reload.');
  const puts = calls.filter((call) => call.method === 'PUT').map((call) => JSON.parse(call.body).expectedEditVersion);
  expect(puts).toEqual(['loaded-version', 'saved-version']);
});

it('duplicates a unit-bearing building as a unit-less copy while the gate is off, so the copy can be saved', async () => {
  saved.bidToolsEnabled = false;
  saved.proposal.buildings[0].lineItems[0] = { ...saved.proposal.buildings[0].lineItems[0], id: 'saved-line', unit: 'acre' };
  mount(); await screen.findByDisplayValue('Synthetic proposal');
  fireEvent.click(screen.getByTitle('Duplicate building'));
  fireEvent.click(screen.getByRole('button', { name: 'Save proposal' }));
  await screen.findByRole('button', { name: 'Saved' });
  const payload = JSON.parse(calls.find((call) => call.method === 'PUT').body);
  expect(payload.proposal.buildings).toHaveLength(2);
  expect(payload.proposal.buildings[0].lineItems[0]).toMatchObject({ id: 'saved-line', unit: 'acre' });
  expect(payload.proposal.buildings[1].lineItems[0].unit).toBeFalsy();
  expect(payload.proposal.buildings[1].lineItems[0].id).not.toBe('saved-line');
});

it('withholds the costing margin while any program row is incomplete, exactly as the save refuses it (GH codex P2 r10 on #4270)', async () => {
  mount();
  await screen.findByDisplayValue('Synthetic proposal');
  openBidTools();
  fireEvent.click(screen.getByRole('button', { name: 'Add project cost' }));
  fireEvent.change(screen.getByLabelText('Cost description'), { target: { value: 'Private crew hours' } });
  fireEvent.change(screen.getByLabelText('Cost quantity', { exact: true }), { target: { value: '1' } });
  fireEvent.change(screen.getByLabelText('Cost per unit'), { target: { value: '1' } });
  expect(screen.getByText('$399.00')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Add program' }));
  fireEvent.click(screen.getByRole('button', { name: 'Blank program' }));
  expect(screen.queryByText('$399.00')).not.toBeInTheDocument();
  expect(screen.getByText(/Fix the quoted itemization before comparing costs: Every program row needs a name/)).toBeInTheDocument();
});

it('offers neither Review and send nor Mark won while the saved fixed date has passed, and again once a later date is saved (GH codex P2 r5 on #4309)', async () => {
  saved.estimate.status = 'sent';
  saved.proposal.validThrough = '2020-01-01';
  mount();
  await screen.findByDisplayValue('Synthetic proposal');
  expect(screen.getByText(/The bid validity date has passed/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Review and send' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Mark won' })).not.toBeInTheDocument();
  expect(screen.getByLabelText(/Valid through \(Eastern time\)/)).toBeEnabled();
  fireEvent.change(screen.getByLabelText(/Valid through \(Eastern time\)/), { target: { value: '2099-12-21' } });
  // Not yet saved: the server still holds the old date.
  expect(screen.queryByRole('button', { name: 'Review and send' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Save proposal' }));
  await screen.findByRole('button', { name: 'Saved' });
  expect(screen.getByRole('button', { name: 'Review and send' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Mark won' })).toBeInTheDocument();
});

it('updates costing eligibility when tax pushes the combined first invoice over capacity', async () => {
  saved.proposal = { ...saved.proposal, taxRate: 0,
    programs: [{ label: 'Synthetic program', pricePerApplication: 95000000, frequencyPerYear: 1, taxable: true }],
    correctiveWork: [{ label: 'Synthetic correction', amount: 1000000, taxable: false }],
  };
  saved.projectCosting = { revenueYears: 1, rows: [{ category: 'labor', description: 'Synthetic cost', quantity: 1, unit: 'hour', unitCost: 10, occurrences: 1 }] };
  mount(); await screen.findByText('$95,999,990.00');
  fireEvent.change(screen.getByLabelText('Tax rate (%) — taxable lines only'), { target: { value: '7' } });
  expect(screen.queryByText('$95,999,990.00')).not.toBeInTheDocument();
  expect(screen.getByText(/combined acceptance invoice/)).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Tax rate (%) — taxable lines only'), { target: { value: '0' } });
  expect(screen.getByText('$95,999,990.00')).toBeInTheDocument();
});


it('includes the reviewed Cove submission date in the export request', async () => {
  mount();
  await screen.findByDisplayValue('Synthetic proposal');
  openBidTools();
  fireEvent.change(screen.getByLabelText('Form layout'), { target: { value: 'cove_termite' } });
  fireEvent.change(screen.getByLabelText('Submission date'), { target: { value: '2026-09-22' } });
  fireEvent.change(screen.getByLabelText('Original PDF'), { target: { files: [new File(['%PDF-'], 'original.pdf', { type: 'application/pdf' })] } });
  fireEvent.change(screen.getByLabelText('Form row for Quarterly service'), { target: { value: 'apartments' } });
  vi.stubGlobal('URL', { ...URL, createObjectURL: () => 'blob:synthetic', revokeObjectURL: () => {} });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  fireEvent.click(screen.getByRole('button', { name: 'Download filled bid form' }));
  await waitFor(() => expect(calls.some((call) => call.url.endsWith('/bid-form.pdf'))).toBe(true));
  const options = JSON.parse(calls.find((call) => call.url.endsWith('/bid-form.pdf')).body.get('options'));
  expect(options.details.submissionDate).toBe('2026-09-22');
});

it('keeps the mosquito misting identity on lines and programs through an ordinary save', async () => {
  saved.proposal = {
    ...saved.proposal,
    buildings: [{ name: 'Home', lineItems: [
      { id: 'line-install', description: 'Essential system (drum) Installation', quantity: 1, unitPrice: 4000, frequency: 'one_time', taxable: false, service: 'mosquito_misting_installation' },
      { id: 'line-commercial', description: 'Commercial misting', quantity: 1, unitPrice: 9000, frequency: 'one_time', taxable: false, service: 'commercial_pest', originalRequestedService: 'mosquito_misting', quoteRequired: true },
      { id: 'line-plain', description: 'Quarterly service', quantity: 1, unitPrice: 100, frequency: 'quarterly', taxable: false },
    ] }],
  };
  mount(); await screen.findByDisplayValue('Synthetic proposal');
  fireEvent.change(screen.getByDisplayValue('Synthetic proposal'), { target: { value: 'Ordinary edit' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save proposal' }));
  await screen.findByRole('button', { name: 'Saved' });
  const lines = JSON.parse(calls.find((call) => call.method === 'PUT').body).proposal.buildings[0].lineItems;
  expect(lines.find((l) => l.id === 'line-install')).toMatchObject({ service: 'mosquito_misting_installation' });
  expect(lines.find((l) => l.id === 'line-commercial')).toMatchObject({ service: 'commercial_pest', originalRequestedService: 'mosquito_misting', quoteRequired: true });
  expect(lines.find((l) => l.id === 'line-plain')).not.toHaveProperty('service');
});

it('keeps the misting program identity through an ordinary save', async () => {
  saved.proposal = {
    ...saved.proposal,
    buildings: [],
    programs: [{ service: 'mosquito', identity: 'mosquito_misting', label: 'Misting plan', frequencyPerYear: 12, pricePerApplication: 59, taxable: false, note: null, inclusions: [], exclusions: [], buildings: [] }],
  };
  mount(); await screen.findByDisplayValue('Synthetic proposal');
  fireEvent.change(screen.getByDisplayValue('Synthetic proposal'), { target: { value: 'Ordinary edit' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save proposal' }));
  await screen.findByRole('button', { name: 'Saved' });
  const programs = JSON.parse(calls.find((call) => call.method === 'PUT').body).proposal.programs;
  expect(programs[0]).toMatchObject({ service: 'mosquito', identity: 'mosquito_misting' });
});

const BID_FORM_TITLE = 'Required bid form';
const COST_SHEET_TITLE = 'Project cost sheet · private';
const costRows = [{ category: 'labor', phase: 'Phase A', description: 'Private crew hours', quantity: 40, unit: 'hour', unitCost: 35, occurrences: 1 }];
const sectionVisible = (title) => {
  const heading = screen.queryByText(title);
  return !!heading && heading.closest('[hidden]') === null;
};

it('hides the bid form and cost sheet on a plain proposal until the Bid tools switch is on', async () => {
  mount(); await screen.findByDisplayValue('Synthetic proposal');
  const toggle = screen.getByRole('switch', { name: 'Bid tools' });
  expect(toggle).toHaveAttribute('aria-checked', 'false');
  expect(sectionVisible(BID_FORM_TITLE)).toBe(false);
  expect(sectionVisible(COST_SHEET_TITLE)).toBe(false);
  expect(screen.queryByRole('button', { name: 'Download filled bid form' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Add project cost' })).toBeNull();
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute('aria-checked', 'true');
  expect(sectionVisible(BID_FORM_TITLE)).toBe(true);
  expect(sectionVisible(COST_SHEET_TITLE)).toBe(true);
  expect(screen.getByRole('button', { name: 'Add project cost' })).toBeInTheDocument();
  fireEvent.click(toggle);
  expect(sectionVisible(BID_FORM_TITLE)).toBe(false);
  expect(sectionVisible(COST_SHEET_TITLE)).toBe(false);
});

it('defaults Bid tools on when the proposal already has project cost rows', async () => {
  saved.projectCosting = { revenueYears: 1, rows: costRows };
  mount(); await screen.findByDisplayValue('Synthetic proposal');
  expect(screen.getByRole('switch', { name: 'Bid tools' })).toHaveAttribute('aria-checked', 'true');
  expect(sectionVisible(BID_FORM_TITLE)).toBe(true);
  expect(sectionVisible(COST_SHEET_TITLE)).toBe(true);
});

it('defaults Bid tools on when the proposal has a fixed valid-through date or a unit-bearing line', async () => {
  saved.proposal.validThrough = '2099-12-21';
  mount(); await screen.findByDisplayValue('Synthetic proposal');
  expect(screen.getByRole('switch', { name: 'Bid tools' })).toHaveAttribute('aria-checked', 'true');
  cleanup();
  delete saved.proposal.validThrough;
  Object.assign(saved.proposal.buildings[0].lineItems[0], { id: 'saved-line', unit: 'acre' });
  mount(); await screen.findByDisplayValue('Synthetic proposal');
  expect(screen.getByRole('switch', { name: 'Bid tools' })).toHaveAttribute('aria-checked', 'true');
});

it('still saves the cost rows and valid-through date while Bid tools is switched off', async () => {
  saved.projectCosting = { revenueYears: 1, rows: costRows };
  saved.proposal.validThrough = '2099-12-21';
  mount(); await screen.findByDisplayValue('Synthetic proposal');
  fireEvent.click(screen.getByRole('switch', { name: 'Bid tools' }));
  expect(sectionVisible(COST_SHEET_TITLE)).toBe(false);
  fireEvent.change(screen.getByDisplayValue('Synthetic proposal'), { target: { value: 'Edit while hidden' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save proposal' }));
  await screen.findByRole('button', { name: 'Saved' });
  const payload = JSON.parse(calls.find((call) => call.method === 'PUT').body);
  expect(payload.projectCosting.rows[0]).toMatchObject({ description: 'Private crew hours', quantity: 40, unitCost: 35 });
  expect(payload.proposal.validThrough).toBe('2099-12-21');
  // Switching back on shows the same data, untouched.
  fireEvent.click(screen.getByRole('switch', { name: 'Bid tools' }));
  expect(screen.getByLabelText('Cost description')).toHaveValue('Private crew hours');
});

it('keeps the chosen bid-form state when the switch is toggled off and on', async () => {
  mount(); await screen.findByDisplayValue('Synthetic proposal');
  openBidTools();
  fireEvent.change(screen.getByLabelText('Form row for Quarterly service'), { target: { value: 'application' } });
  openBidTools(); openBidTools();
  expect(screen.getByLabelText('Form row for Quarterly service')).toHaveValue('application');
});

it('shows no Bid tools switch and no bid sections when the gate is off', async () => {
  saved.bidToolsEnabled = false;
  mount(); await screen.findByDisplayValue('Synthetic proposal');
  expect(screen.queryByRole('switch', { name: 'Bid tools' })).toBeNull();
  expect(screen.queryByText(BID_FORM_TITLE)).toBeNull();
  expect(screen.queryByText(COST_SHEET_TITLE)).toBeNull();
});

// A program's visit length sizes the first visit the customer books online. It saves as a
// number when typed and stays off the payload when blank, so the server keeps no key for it.
it('saves a program visit length when typed and leaves it off when blank', async () => {
  saved.proposal = {
    enabled: true, buildingUse: 'nonresidential', title: 'Synthetic proposal', buildings: [],
    programs: [{ id: 'program-1', service: 'pest', label: 'Interior Pest Control', frequencyPerYear: 12, pricePerApplication: 81.67, taxable: true }],
  };
  mount(); await screen.findByDisplayValue('Synthetic proposal');
  const minutes = screen.getByLabelText('Visit length in minutes');
  expect(minutes).toHaveValue(null);
  fireEvent.click(screen.getByRole('button', { name: 'Save proposal' }));
  await screen.findByRole('button', { name: 'Saved' });
  expect(JSON.parse(calls.find((call) => call.method === 'PUT').body).proposal.programs[0]).not.toHaveProperty('visitMinutes');
  calls.length = 0;
  fireEvent.change(minutes, { target: { value: '30' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save proposal' }));
  await waitFor(() => expect(calls.some((call) => call.method === 'PUT')).toBe(true));
  expect(JSON.parse(calls.find((call) => call.method === 'PUT').body).proposal.programs[0]).toMatchObject({ visitMinutes: 30 });
});

it('arms beforeunload and leave guard when dirty and preserves the editor if post-send reload fails', async () => {
  mount();
  const titleInput = await screen.findByDisplayValue('Synthetic proposal');
  fireEvent.change(titleInput, { target: { value: 'Dirty proposal' } });
  const unload = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(unload);
  expect(unload.defaultPrevented).toBe(true);


  fireEvent.click(screen.getByRole('button', { name: 'Estimates' }));
  fireEvent.click(within(screen.getByRole("dialog", { name: "Confirmation" })).getByRole("button", { name: "Cancel" }));
  expect(screen.getByDisplayValue('Dirty proposal')).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Review and send' }));
  fireEvent.click(await screen.findByLabelText('Email'));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm send' }));
  await screen.findByText(/provider accepted; delivery not confirmed/);
  holdNextGet = async () => { throw new Error('Transient reload failure'); };
  fireEvent.click(screen.getByRole('button', { name: 'Done' }));
  expect(await screen.findByText(/Saved, but could not refresh the proposal: Transient reload failure/)).toBeInTheDocument();
  expect(screen.getByDisplayValue('Dirty proposal')).toBeInTheDocument();
});
