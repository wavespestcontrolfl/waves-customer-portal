// @vitest-environment jsdom
/**
 * The create popup once its report is saved: a send without a clean answer leaves no button that
 * could send a second copy, and a saved report keeps its customer, its type and its later edits.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('./WdoIntelligenceBar', () => ({ default: () => null }));
vi.mock('./DictationButton', () => ({ default: () => null }));
vi.mock('../AddressAutocomplete', () => ({ default: () => null }));
vi.mock('./WdoSignaturePad', () => ({
  default: ({ captureRef }) => {
    captureRef.current = { read: () => ({ signature: 'ink', signer_name: 'Sam Rivera', signer_id_card: 'JE1' }), clear: () => {} };
    return null;
  },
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
  vi.stubGlobal('fetch', vi.fn((url, opts = {}) => (answer(opts)[request(url, opts)] || (() => reply({})))()));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const box = (key) => document.querySelector(`#create-project-wdo_inspection-${key}`);
const fillBox = (key, value) => fireEvent.change(box(key), { target: { value } });
const tapSignAndSend = ({ structures = 'Main home', couldNot = 'None' } = {}) => {
  fillBox('structures_inspected', structures);
  fillBox('inaccessible_areas', couldNot);
  fireEvent.click(screen.getByRole('button', { name: 'None visible' }));
  fireEvent.click(screen.getByRole('button', { name: 'Sign and send report' }));
};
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

// Answers the question in its own popup: the button that names the action, or Cancel.
const popup = () => screen.findByRole('dialog', { name: 'Confirmation' });
const tapInPopup = async (name) => fireEvent.click(within(await popup()).getByRole('button', { name }));

// With one way to send, "Sign and send" already started it; with several, or to try again, its button does.
async function tapSend(way, { started = WAYS[way].only } = {}) {
  if (!started) fireEvent.click(await screen.findByRole('button', { name: way }));
  if (WAYS[way].agree) await tapInPopup(WAYS[way].agree);
}

async function saveAndSign(props) {
  await openForm(props);
  tapSignAndSend();
}

async function saveWithAPhotoThatFails(props) {
  server.photo = failure('storage unavailable');
  await openForm(props);
  const pickers = document.querySelectorAll('input[type="file"]:not([capture])');
  fireEvent.change(pickers[pickers.length - 1], { target: { files: [new File(['photo'], 'evidence.jpg', { type: 'image/jpeg' })] } });
  await screen.findByText('evidence.jpg');
  tapSignAndSend();
  await screen.findByText(/some photos did not upload/);
}

const prepaid = () => { server.load = () => reply({ project: {}, closeoutPreview: { billing: { reason: 'prepaid_covered' } } }); };
const savedCard = () => { server.cards = [{ id: 'pm-card', method_type: 'card', brand: 'visa', last_four: '4242' }]; };
const holdOffered = () => { server.load = () => reply({ project: { report_payment_hold_available: true }, closeoutPreview: { billing: { reason: 'invoice_required' } } }); };
const WAYS = {
  'Send report & finish service': { setup: prepaid, at: SEND, leg: 'report', only: true },
  'Send invoice & report': { setup: () => {}, at: SEND_WITH_INVOICE, leg: 'invoice', agree: 'Send invoice', only: true },
  'Charge Visa •••• 4242 & finish service': { setup: savedCard, at: SEND, leg: 'report', agree: 'Charge $250.00' },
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
    await tapSend(way);

    expect((await screen.findByRole('alert')).textContent).toMatch(/verify status before retrying|email outcome is unknown/);
    // Editing would come back to a fresh step with its send buttons, so it goes too.
    expect(buttons().filter((text) => /send|charge|deliver|finish|invoice|edit/i.test(text))).toEqual([]);
    expect(buttons()).toContain('Save for later');
    expect(realSends(at)).toHaveLength(1);
    expect(hits(CLOSE)).toHaveLength(0);
    if (way.startsWith('Charge')) {
      expect(screen.getByText(/^Card payment received\. Check on the Forms page/)).toBeTruthy();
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
    await tapSend(way);
    await screen.findByRole('alert');
    server[leg] = () => reply({ sent: true });
    await tapSend(way, { started: false });
    await waitFor(() => expect(hits(CLOSE)).toHaveLength(1));
    expect(realSends(at)).toHaveLength(2);
  });

  it.each([
    ['Send invoice & report', WAYS['Send invoice & report'].setup],
    ['Charge Visa •••• 4242 & finish service', savedCard],
    ['Invoice now, report after payment', holdOffered],
  ])('"%s" moves no money and sends nothing on Cancel', async (way, setup) => {
    setup();
    await saveAndSign();
    if (!WAYS[way]?.only) fireEvent.click(await screen.findByRole('button', { name: way }));
    await tapInPopup('Cancel');
    await waitFor(() => expect(screen.getByRole('button', { name: way }).disabled).toBe(false));
    expect(hits('POST /admin/invoices/inv-1/charge-card')).toHaveLength(0);
    expect(realSends(SEND)).toHaveLength(0);
    expect(realSends(SEND_WITH_INVOICE)).toHaveLength(0);
    expect(hits(CLOSE)).toHaveLength(0);
  });

  it('says so when the report already went out, and sends nothing new', async () => {
    prepaid();
    server.report = failure('This report was sent while you were confirming.', 409, 'report_already_sent');
    await saveAndSign();
    expect((await screen.findByRole('alert')).textContent).toMatch(/already sent, so nothing new went out/);
    expect(bodyOf(hits(SEND)[0][1])).toEqual({ expected_sent: false });
    expect(screen.queryByRole('button', { name: 'Send report & finish service' })).toBeNull();
  });
});

describe('what the sign step says and offers', () => {
  it('a held report is never called delivered when only the close fails', async () => {
    holdOffered();
    server.invoice = () => reply({ sent: true, report_held: true, channels: { email: { ok: true } }, invoice: { id: 'inv-1', invoice_number: 'INV-1001' } });
    server.close = failure('Temporary closeout failure');
    await saveAndSign();
    fireEvent.click(await screen.findByRole('button', { name: 'Invoice now, report after payment' }));
    await tapInPopup('Send invoice');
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
    tapSignAndSend();
    expect((await screen.findByRole('alert')).textContent).toMatch(/billing for this visit did not load/);
    expect(buttons().filter((text) => /invoice|charge|finish/i.test(text))).toEqual([]);

    server.load = loaded;
    tapSignAndSend();
    await popup();
    expect(hits('POST /admin/projects')).toHaveLength(1);
  });

  it('a technician sends the report once, without the billing, saved cards or closing the visit', async () => {
    server.load = failure();
    await saveAndSign({ allowInvoiceCompletion: false });
    expect(await screen.findByText(/report was delivered\. The office bills and finishes the visit\./)).toBeTruthy();
    expect(buttons()).toEqual(expect.arrayContaining(['Done']));
    expect(screen.queryByRole('button', { name: /Send/ })).toBeNull();
    expect(realSends(SEND).map(([, opts]) => bodyOf(opts))).toEqual([{ expected_sent: false }]);
    expect(hits(SEND_WITH_INVOICE)).toHaveLength(0);
    expect(hits(CLOSE)).toHaveLength(0);
    expect(hits('GET /admin/customers/9/cards')).toHaveLength(0);
  });

  it('the question names the third party that gets the invoice', async () => {
    server.routing = { payer_billed: true, report_only: true, recipient: 'buyer@example.com', payer: 'ap@example.com' };
    await saveAndSign();
    const question = (await popup()).textContent;
    expect(question).toContain('The invoice goes to ap@example.com, who pays for this service. The customer gets only the WDO report.');
    expect(question).not.toContain('The customer receives the invoice');
  });
});

describe('blank boxes on a WDO report', () => {
  const saves = () => hits('POST /admin/projects');

  it('asks by name, and "Fill in" saves and sends nothing and opens the first blank box', async () => {
    prepaid();
    await openForm();
    tapSignAndSend({ structures: ' ', couldNot: '' });
    const question = (await popup()).textContent;
    expect(question).toContain('"Structures inspected" is blank.');
    expect(question).toContain('"Could not inspect" is blank. Type the places and why, or "None."');
    await tapInPopup('Fill in');
    await waitFor(() => expect(document.activeElement).toBe(box('structures_inspected')));
    expect(saves()).toHaveLength(0);
    expect(realSends(SEND)).toHaveLength(0);
  });

  it('names only the blank one, and "Send anyway" sends the report once', async () => {
    prepaid();
    await openForm();
    tapSignAndSend({ couldNot: '' });
    expect((await popup()).textContent).not.toContain('Structures inspected');
    await tapInPopup('Send anyway');
    await waitFor(() => expect(hits(CLOSE)).toHaveLength(1));
    expect(realSends(SEND)).toHaveLength(1);
  });

  it('asks nothing when both are filled in', async () => {
    prepaid();
    await saveAndSign();
    await waitFor(() => expect(hits(CLOSE)).toHaveLength(1));
    expect(screen.queryByRole('dialog', { name: 'Confirmation' })).toBeNull();
  });
});

describe('a report that is already saved', () => {
  it('asks before it drops a later edit, and not when nothing changed', async () => {
    const onClose = vi.fn();
    await saveAndSign({ onClose });
    await tapInPopup('Cancel');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Edit' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(fee(), { target: { value: '200' } });
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect((await popup()).textContent).toContain('Discard unsaved report edits?');
    await tapInPopup('Cancel');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Confirmation' })).toBeNull());
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.change(fee(), { target: { value: '175' } });
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog', { name: 'Confirmation' })).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('a new report with one type on offer opens on that type', async () => {
    render(<CreateProjectModal defaultCustomerId="9" allowedProjectTypes={['pest_inspection']} onClose={() => {}} />);
    expect(await screen.findByText(PROJECT_TYPES.pest_inspection.findingsFields[0].label)).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: /Project type/ })).toBeNull();
  });

  it('keeps its customer and its type', async () => {
    const props = { presentation: 'modal', allowedProjectTypes: ['wdo_inspection', 'pest_inspection'] };
    await openForm(props);
    const type = () => screen.getByRole('combobox', { name: /Project type/ });
    expect(type().disabled).toBe(false);
    expect([...type().options].map((option) => option.textContent)).toContain(PROJECT_TYPES.pest_inspection.label);
    expect(screen.getByRole('button', { name: 'Change' })).toBeTruthy();
    cleanup();

    await saveWithAPhotoThatFails(props);
    expect(type().disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Change' })).toBeNull();
  });
});

it('report fields that did not load can be asked for again', async () => {
  server.types = failure();
  const opened = openForm();
  expect((await screen.findByRole('alert')).textContent).toMatch(/Could not load the report fields/);
  server.types = () => reply({ types: PROJECT_TYPES });
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await opened;
  expect(screen.queryByRole('alert')).toBeNull();
});
