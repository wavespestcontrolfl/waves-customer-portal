// @vitest-environment jsdom
/**
 * The create popup once its report is saved: a send without a clean answer leaves no button that
 * could send a second copy, and a saved report keeps its customer, its type and its later edits.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('./WdoIntelligenceBar', () => ({ default: () => null }));
vi.mock('./DictationButton', () => ({ default: () => null }));
vi.mock('../AddressAutocomplete', () => ({ default: () => null }));
vi.mock('./WdoSignaturePad', () => ({
  default: (props) => (
    <button
      type="button"
      onClick={() => props.onChanged({ signed: true, signer_name: 'Sam Rivera', signed_at: '2026-07-16T23:00:00.000Z' })}
    >mock-sign-saved</button>
  ),
}));

import CreateProjectModal from './CreateProjectModal';
import * as projectTypesModule from '../../../../server/services/project-types.js';

const PROJECT_TYPES = projectTypesModule.PROJECT_TYPES || projectTypesModule.default?.PROJECT_TYPES;
const SEND = 'POST /admin/projects/p-1/send';
const SEND_WITH_INVOICE = 'POST /admin/projects/p-1/send-with-invoice';
const CLOSE = 'POST /admin/projects/p-1/close';

const reply = (payload, status = 200) => Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(payload) });
const failure = (error = 'Internal server error', status = 500, code) => () => reply({ error, code }, status);
const request = (url, opts = {}) => `${opts.method || 'GET'} ${String(url).replace(/^.*?(?=\/admin\/)/, '').split('?')[0]}`;
const bodyOf = (opts) => (typeof opts?.body === 'string' ? JSON.parse(opts.body) : {});
const hits = (at) => fetch.mock.calls.filter(([url, opts]) => request(url, opts) === at);
// Not the preview and not the draft: only the request that reaches the customer.
const realSends = (at) => hits(at).filter(([, opts]) => !bodyOf(opts).dry_run && !bodyOf(opts).prepare_invoice);

let server;
beforeEach(() => {
  server = {
    types: () => reply({ types: PROJECT_TYPES }),
    cards: [],
    routing: undefined,
    save: () => reply({ project: { id: 'p-1', project_type: 'wdo_inspection' } }),
    load: () => reply({ project: { id: 'p-1' }, closeoutPreview: { billing: { reason: 'invoice_required' } } }),
    photo: () => reply({}),
    report: () => reply({ sent: true }),
    invoice: () => reply({ sent: true, invoice: { id: 'inv-1', invoice_number: 'INV-1001' } }),
    close: () => reply({ project: { id: 'p-1', status: 'closed' } }),
  };
  const answer = (opts) => ({
    'GET /admin/projects/types': () => server.types(),
    'GET /admin/customers/9/cards': () => reply({ cards: server.cards }),
    'POST /admin/projects': () => server.save(),
    'PUT /admin/projects/p-1': () => server.save(),
    'GET /admin/projects/p-1': () => server.load(),
    'POST /admin/projects/p-1/photos': () => server.photo(),
    [SEND]: () => server.report(),
    [SEND_WITH_INVOICE]: () => (bodyOf(opts).dry_run || bodyOf(opts).prepare_invoice
      ? reply({ invoice: { id: 'inv-1', total: 250 }, email_routing: server.routing })
      : server.invoice()),
    'POST /admin/invoices/inv-1/charge-card-quote': () => reply({ quote: { base: 250, surcharge: 0, total: 250 } }),
    'POST /admin/invoices/inv-1/charge-card': () => reply({ ok: true }),
    [CLOSE]: () => server.close(),
  });
  vi.stubGlobal('confirm', vi.fn(() => true));
  vi.stubGlobal('fetch', vi.fn((url, opts = {}) => (answer(opts)[request(url, opts)] || (() => reply({})))()));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const fee = () => document.querySelector('#create-project-wdo_inspection-inspection_fee');
const buttons = () => screen.getAllByRole('button').map((button) => button.textContent);

async function openForm(props = {}) {
  render(
    <CreateProjectModal
      theme="light"
      presentation="sheet"
      defaultCustomerId="9"
      defaultCustomerLabel="Synthetic Customer"
      defaultScheduledServiceId="55"
      defaultProjectDate="2026-07-16"
      defaultInspectionFee={175}
      defaultProjectType="wdo_inspection"
      allowedProjectTypes={['wdo_inspection']}
      allowInvoiceCompletion
      onClose={() => {}}
      onCreated={() => {}}
      {...props}
    />,
  );
  await waitFor(() => expect(fee()).toBeTruthy());
}

async function saveAndSign(props) {
  await openForm(props);
  fireEvent.click(screen.getByRole('button', { name: 'Save Report' }));
  fireEvent.click(await screen.findByText('mock-sign-saved'));
}

async function saveWithAPhotoThatFails(props) {
  server.photo = failure('storage unavailable');
  await openForm(props);
  const pickers = document.querySelectorAll('input[type="file"]:not([capture])');
  fireEvent.change(pickers[pickers.length - 1], { target: { files: [new File(['photo'], 'evidence.jpg', { type: 'image/jpeg' })] } });
  await screen.findByText('evidence.jpg');
  fireEvent.click(screen.getByRole('button', { name: /^Save (Report|Draft)$/ }));
  await screen.findByText(/some photos did not upload/);
}

const prepaid = () => { server.load = () => reply({ project: {}, closeoutPreview: { billing: { reason: 'prepaid_covered' } } }); };
const savedCard = () => { server.cards = [{ id: 'pm-card', method_type: 'card', brand: 'visa', last_four: '4242' }]; };
const WAYS = {
  'Send report & finish service': { setup: prepaid, at: SEND, leg: 'report' },
  'Send invoice & report': { setup: () => {}, at: SEND_WITH_INVOICE, leg: 'invoice' },
  'Charge Visa •••• 4242 & finish service': { setup: savedCard, at: SEND, leg: 'report' },
};
const UNCLEAR = {
  'the connection drops': () => Promise.reject(new TypeError('Failed to fetch')),
  'the answer is cut off': () => Promise.resolve({ ok: true, status: 200, json: () => Promise.reject(new SyntaxError('cut off')) }),
  'the server fails part way': failure(),
  'the email outcome is unknown': () => reply({ sent: false, channels: { email: { ok: false, uncertain: true } } }),
};

describe('a send without a clean answer', () => {
  const cases = Object.keys(WAYS).flatMap((way) => Object.keys(UNCLEAR).map((outcome) => [way, outcome]));

  it.each(cases)('"%s" offers no second send when %s', async (way, outcome) => {
    const { setup, at, leg } = WAYS[way];
    setup();
    server[leg] = UNCLEAR[outcome];
    await saveAndSign();
    fireEvent.click(await screen.findByRole('button', { name: way }));

    expect((await screen.findByRole('alert')).textContent).toMatch(/verify status before retrying|email outcome is unknown/);
    // Editing would come back to a fresh step with its send buttons, so it goes too.
    expect(buttons().filter((text) => /send|charge|deliver|finish|invoice|edit/i.test(text))).toEqual([]);
    expect(buttons()).toContain('Save for later');
    expect(realSends(at)).toHaveLength(1);
    expect(hits(CLOSE)).toHaveLength(0);
    if (way.startsWith('Charge')) {
      expect(screen.getByText(/^Card payment received\. Check on the Reports page/)).toBeTruthy();
      expect(hits('POST /admin/invoices/inv-1/charge-card')).toHaveLength(1);
    }
  });

  it.each([
    ['Send report & finish service', 'a refusal', failure('No email on file', 422)],
    ['Send invoice & report', 'a refusal', failure('The invoice changed after preview', 409)],
    ['Send report & finish service', 'a failure before anything was sent', failure('Could not build the PDF', 500, 'nothing_sent')],
    ['Send invoice & report', 'a failure before anything was sent', failure('Could not build the PDF', 500, 'nothing_sent')],
  ])('"%s" can be pressed again after %s', async (way, _outcome, answer) => {
    const { setup, at, leg } = WAYS[way];
    setup();
    server[leg] = answer;
    await saveAndSign();
    fireEvent.click(await screen.findByRole('button', { name: way }));
    await screen.findByRole('alert');
    server[leg] = () => reply({ sent: true });
    fireEvent.click(screen.getByRole('button', { name: way }));
    await waitFor(() => expect(hits(CLOSE)).toHaveLength(1));
    expect(realSends(at)).toHaveLength(2);
  });

  it('says so when the report already went out, and sends nothing new', async () => {
    prepaid();
    server.report = failure('This report was sent while you were confirming.', 409, 'report_already_sent');
    await saveAndSign();
    fireEvent.click(await screen.findByRole('button', { name: 'Send report & finish service' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/already sent, so nothing new went out/);
    expect(bodyOf(hits(SEND)[0][1])).toEqual({ expected_sent: false });
    expect(screen.queryByRole('button', { name: 'Send report & finish service' })).toBeNull();
  });
});

describe('what the sign step says and offers', () => {
  it('a held report is never called delivered when only the close fails', async () => {
    server.load = () => reply({ project: { report_payment_hold_available: true }, closeoutPreview: { billing: { reason: 'invoice_required' } } });
    server.invoice = () => reply({ sent: true, report_held: true, channels: { email: { ok: true } }, invoice: { id: 'inv-1', invoice_number: 'INV-1001' } });
    server.close = failure('Temporary closeout failure');
    await saveAndSign();
    fireEvent.click(await screen.findByRole('button', { name: 'Invoice now, report after payment' }));
    expect(await screen.findByText(/^Invoice INV-1001 was sent\. The report is held until the invoice is paid\./)).toBeTruthy();

    server.close = () => reply({ project: { id: 'p-1', status: 'closed' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Finish service' }));
    await waitFor(() => expect(hits(CLOSE)).toHaveLength(2));
    expect(realSends(SEND_WITH_INVOICE)).toHaveLength(1);
  });

  it.each([
    ['the request fails', failure()],
    ['the server could not work it out', () => reply({ project: {}, closeoutPreview: null })],
  ])('the office gets no money buttons until the billing has loaded (%s)', async (_label, answer) => {
    const loaded = server.load;
    server.load = answer;
    await openForm();
    fireEvent.click(screen.getByRole('button', { name: 'Save Report' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/billing for this visit did not load/);
    expect(screen.queryByText('mock-sign-saved')).toBeNull();

    server.load = loaded;
    fireEvent.click(screen.getByRole('button', { name: 'Save Report' }));
    expect(await screen.findByText('mock-sign-saved')).toBeTruthy();
    expect(hits('POST /admin/projects')).toHaveLength(1);
  });

  it('a technician signs without the billing, and is never sent for saved cards', async () => {
    server.load = failure();
    await saveAndSign({ allowInvoiceCompletion: false });
    expect(await screen.findByText(/saved for office review/)).toBeTruthy();
    expect(hits('GET /admin/customers/9/cards')).toHaveLength(0);
  });

  it('the question names the third party that gets the invoice', async () => {
    server.routing = { payer_billed: true, report_only: true, recipient: 'buyer@example.com', payer: 'ap@example.com' };
    await saveAndSign();
    fireEvent.click(await screen.findByRole('button', { name: 'Send invoice & report' }));
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    const question = confirm.mock.calls[0][0];
    expect(question).toContain('The invoice goes to ap@example.com, who pays for this service. The customer gets only the WDO report.');
    expect(question).not.toContain('The customer receives the invoice');
  });
});

describe('a report that is already saved', () => {
  it('asks before it drops a later edit, and not when nothing changed', async () => {
    const onClose = vi.fn();
    await saveAndSign({ onClose });
    fireEvent.click(screen.getByRole('button', { name: 'Edit findings' }));
    expect(fee()).toBeTruthy();
    fireEvent.change(fee(), { target: { value: '200' } });
    confirm.mockReturnValue(false);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(confirm).toHaveBeenCalledWith('Discard unsaved report edits?');
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.change(fee(), { target: { value: '175' } });
    confirm.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(confirm).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps its customer and its type', async () => {
    const props = { presentation: 'modal', allowedProjectTypes: ['wdo_inspection', 'pest_inspection'] };
    await openForm(props);
    const other = () => screen.getByRole('button', { name: PROJECT_TYPES.pest_inspection.short || PROJECT_TYPES.pest_inspection.label });
    expect(other().disabled).toBe(false);
    expect(screen.getByRole('button', { name: 'Change' })).toBeTruthy();
    cleanup();

    await saveWithAPhotoThatFails(props);
    expect(other().disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Change' })).toBeNull();
  });
});

it('report fields that did not load can be asked for again', async () => {
  server.types = failure();
  const opened = openForm();
  expect((await screen.findByRole('alert')).textContent).toMatch(/Could not load the report fields/);
  server.types = () => reply({ types: PROJECT_TYPES });
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await opened;
  expect(screen.queryByRole('alert')).toBeNull();
});
