// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import EmailAutomationsPanelV2 from './EmailAutomationsPanelV2';
import panelSource from './EmailAutomationsPanelV2.jsx?raw';

const TEMPLATE = {
  key: 'welcome',
  name: 'Welcome sequence',
  description: 'Sent after sign-up',
  asm_group: 'Onboarding',
  enabled: true,
  has_local_content: true,
  step_count: 1,
  enrollment_counts: { active: 2 },
};

const DETAIL = {
  template: TEMPLATE,
  steps: [{
    id: 'step-1',
    delay_hours: 0,
    subject: 'Hello there',
    preview_text: 'Hi',
    html_body: '<p>Hi</p>',
    text_body: 'Hi',
    enabled: true,
  }],
};

function response(body, ok = true, status = 200) {
  return { ok, status, json: vi.fn(async () => body) };
}

const DETAIL_URL = '/api/admin/automations/templates/welcome';

function detailCalls(fetchMock) {
  return fetchMock.mock.calls.filter(([url, options = {}]) => (
    url === DETAIL_URL && !options.method
  ));
}

// detailResponses: one entry per GET of the detail route, in order.
function stubFetch(detailResponses) {
  const queue = [...detailResponses];
  const fetchMock = vi.fn((url, options = {}) => {
    if (url === '/api/admin/automations/templates') {
      return Promise.resolve(response({ templates: [TEMPLATE] }));
    }
    if (url === DETAIL_URL && !options.method) {
      return Promise.resolve(queue.shift() || response(DETAIL));
    }
    return Promise.resolve(response({}));
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

async function openEditor() {
  const button = await screen.findByRole('button', { name: 'Edit' });
  button.focus();
  fireEvent.click(button);
  return button;
}

describe('Automations panel editor', () => {
  beforeEach(() => {
    localStorage.setItem('waves_admin_token', 'admin-token');
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('shows a failed template detail load with Retry, and Retry fetches again', async () => {
    const fetchMock = stubFetch([response({ error: 'Database unavailable' }, false, 500)]);
    render(<EmailAutomationsPanelV2 />);
    await openEditor();

    const dialog = await screen.findByRole('dialog');
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent('This automation could not be loaded. Nothing was changed.');
    expect(dialog).not.toHaveTextContent('Database unavailable');
    expect(within(dialog).getByRole('button', { name: 'Close' })).toBeInTheDocument();
    expect(detailCalls(fetchMock)).toHaveLength(1);

    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    await within(dialog).findByDisplayValue('Hello there');
    expect(detailCalls(fetchMock)).toHaveLength(2);
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Welcome sequence' })).toBeInTheDocument();
  });

  it('issues a fresh request when Edit is clicked again after a failed load', async () => {
    const fetchMock = stubFetch([response({ error: 'boom' }, false, 500)]);
    render(<EmailAutomationsPanelV2 />);
    await openEditor();

    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByRole('alert');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    await openEditor();
    expect(await screen.findByRole('dialog', { name: 'Welcome sequence' })).toBeInTheDocument();
    expect(detailCalls(fetchMock)).toHaveLength(2);
  });

  it('says a customer search failed instead of showing no customers', async () => {
    const fetchMock = stubFetch([]);
    const base = fetchMock.getMockImplementation();
    fetchMock.mockImplementation((url, options) => (String(url).includes('/admin/customers?')
      ? Promise.resolve(response({ error: 'down' }, false, 500))
      : base(url, options)));
    render(<EmailAutomationsPanelV2 />);
    fireEvent.click(await screen.findByRole('button', { name: /^Send/ }));
    fireEvent.change(await screen.findByRole('searchbox', { name: 'Search customer by name' }), { target: { value: 'smith' } });
    expect(await screen.findByText(/Customers could not be searched/)).toBeInTheDocument();
    expect(screen.queryByText('No customers found.')).not.toBeInTheDocument();
  });

  it('announces the editor as a named dialog, closes on Escape and restores focus', async () => {
    stubFetch([]);
    render(<EmailAutomationsPanelV2 />);
    const opener = await openEditor();

    // Loading state is already part of the labelled dialog surface.
    expect(screen.getByRole('dialog')).toHaveAttribute('aria-modal', 'true');
    const dialog = await screen.findByRole('dialog', { name: 'Welcome sequence' });
    await within(dialog).findByDisplayValue('Hello there');
    expect(dialog.contains(document.activeElement)).toBe(true);

    fireEvent.keyDown(document.activeElement || document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(opener).toHaveFocus();
  });

  it('keeps Tab inside the editor', async () => {
    stubFetch([]);
    render(<EmailAutomationsPanelV2 />);
    await openEditor();
    const dialog = await screen.findByRole('dialog', { name: 'Welcome sequence' });
    await within(dialog).findByDisplayValue('Hello there');

    for (let i = 0; i < 40; i += 1) {
      fireEvent.keyDown(document.activeElement, { key: 'Tab' });
      expect(dialog.contains(document.activeElement)).toBe(true);
    }
  });

  it('closes only the step preview on Escape and leaves the editor open', async () => {
    stubFetch([]);
    render(<EmailAutomationsPanelV2 />);
    await openEditor();
    const editor = await screen.findByRole('dialog', { name: 'Welcome sequence' });
    await within(editor).findByDisplayValue('Hello there');

    const previewButton = within(editor).getByRole('button', { name: 'Preview' });
    previewButton.focus();
    fireEvent.click(previewButton);
    const preview = await screen.findByRole('dialog', { name: 'Step preview' });
    expect(preview.contains(document.activeElement)).toBe(true);

    fireEvent.keyDown(document.activeElement, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Step preview' })).not.toBeInTheDocument());
    expect(screen.getByRole('dialog', { name: 'Welcome sequence' })).toBeInTheDocument();
    expect(previewButton).toHaveFocus();
  });

  it('shows the steps under the name alone: no description, stored words or labels in capitals', async () => {
    const detail = { template: { ...TEMPLATE, step_count: 2 }, steps: [
      DETAIL.steps[0],
      { ...DETAIL.steps[0], id: 'step-2', delay_hours: 48, subject: 'Second', gate_controlled: true, enabled: true },
    ] };
    stubFetch([response(detail)]);
    render(<EmailAutomationsPanelV2 />);
    await openEditor();
    const editor = await screen.findByRole('dialog', { name: 'Welcome sequence' });
    await within(editor).findByDisplayValue('Second');

    expect(editor).toHaveTextContent('Step 1 Sent at the start');
    expect(editor).toHaveTextContent('Step 2 48 hours after step 1');
    for (const name of ['Preview', 'Copy', 'Draft', 'Delete', 'Save']) {
      expect(within(editor).getAllByRole('button', { name })).toHaveLength(2);
    }
    expect(within(editor).getAllByRole('textbox', { name: 'Subject' })).toHaveLength(2);
    expect(within(editor).getByRole('textbox', { name: 'Test address' })).toHaveValue('contact@wavespestcontrol.com');
    // A step the new-lead switch controls says so in plain words and has no tick of its own: only step 1 has one.
    expect(editor).toHaveTextContent('Sent only while new-lead follow-ups are switched on.');
    expect(within(editor).getAllByRole('checkbox', { name: 'Send this step' })).toHaveLength(1);

    expect(editor).not.toHaveTextContent(/Sent after sign-up|Onboarding|key:|GATE_|SendGrid|Fires |skipped/);
    expect(editor.querySelectorAll('[class~="uppercase"], [placeholder]')).toHaveLength(0);
  });

  it('renders no text below the 14px readability floor', () => {
    const source = panelSource;
    expect(source.match(/\btext-(?:11|12|13|xs)\b/g)).toBeNull();
    expect(source.match(/text-\[\d+px\]/g)).toBeNull();
  });

  it('renders the list and the open editor without sub-14px text classes', async () => {
    stubFetch([]);
    const { baseElement } = render(<EmailAutomationsPanelV2 />);
    await openEditor();
    const editor = await screen.findByRole('dialog', { name: 'Welcome sequence' });
    await within(editor).findByDisplayValue('Hello there');
    const small = '[class~="text-11"], [class~="text-12"], [class~="text-13"]';
    expect(baseElement.querySelectorAll(small)).toHaveLength(0);
  });

  it('preserves unsaved edits in sibling steps when saving another step', async () => {
    const twoStepsDetail = {
      template: { ...TEMPLATE, step_count: 2 },
      steps: [
        { ...DETAIL.steps[0], id: 'step-1', subject: 'Step 1 original' },
        { ...DETAIL.steps[0], id: 'step-2', delay_hours: 24, subject: 'Step 2 original' },
      ],
    };
    const fetchMock = vi.fn((url, options = {}) => {
      if (url === '/api/admin/automations/templates') {
        return Promise.resolve(response({ templates: [{ ...TEMPLATE, step_count: 2 }] }));
      }
      if (url === DETAIL_URL && !options.method) {
        return Promise.resolve(response(twoStepsDetail));
      }
      if (url === '/api/admin/automations/steps/step-1' && options.method === 'PUT') {
        return Promise.resolve(response({ ok: true }));
      }
      return Promise.resolve(response({}));
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<EmailAutomationsPanelV2 />);
    await openEditor();
    const dialog = await screen.findByRole('dialog', { name: 'Welcome sequence' });
    const step2Subject = await within(dialog).findByDisplayValue('Step 2 original');
    fireEvent.change(step2Subject, { target: { value: 'Step 2 unsaved draft' } });

    const step1Subject = within(dialog).getByDisplayValue('Step 1 original');
    fireEvent.change(step1Subject, { target: { value: 'Step 1 edited' } });
    fireEvent.click(within(dialog).getAllByRole('button', { name: 'Save' })[0]);

    await waitFor(() => expect(within(dialog).getByText('Saved.')).toBeInTheDocument());
    expect(within(dialog).getByDisplayValue('Step 2 unsaved draft')).toBeInTheDocument();
  });
});

// One list, and every write answered by `writes[<METHOD> <path>]` (a function
// or a response), so each test names only the request it is about.
function stubPanel({ templates = [TEMPLATE], detail = DETAIL, writes = {} } = {}) {
  let list = templates;
  const fetchMock = vi.fn((url, options = {}) => {
    const path = String(url).replace('/api', '');
    const write = writes[`${options.method || 'GET'} ${path}`];
    if (write) return Promise.resolve(typeof write === 'function' ? write(options) : write);
    if (path === '/admin/automations/templates') return Promise.resolve(response({ templates: list }));
    if (url === DETAIL_URL && !options.method) return Promise.resolve(response(detail));
    return Promise.resolve(response({}));
  });
  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, setList: (next) => { list = next; } };
}

const sent = (fetchMock, method, path) => fetchMock.mock.calls
  .filter(([url, options = {}]) => url === `/api${path}` && options.method === method)
  .map(([, options]) => JSON.parse(options.body || '{}'));

const WAITING = { ...TEMPLATE, enabled: false };
const SWITCH_PATH = '/admin/automations/templates/welcome';
const QUESTION = 'Turn on Welcome sequence? 2 people are partway through it. Steps already due start sending within a minute.';

describe('Automations panel actions', () => {
  beforeEach(() => {
    localStorage.setItem('waves_admin_token', 'admin-token');
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  // The list is the sequences and nothing else (owner 2026-12-19 audit): no
  // heading or paragraph over it, and each row is a name, at most one fact,
  // the switch and its actions.
  it('lists each sequence by name with the one fact that needs a look, and offers Send only where it can send', async () => {
    const row = (name, overrides) => ({ ...TEMPLATE, key: name, name, enrollment_counts: { active: 0 }, ...overrides });
    stubPanel({ templates: [
      row('Running', { enrollment_counts: { active: 2 } }),
      row('One waiting', { enrollment_counts: { active: 1 } }),
      row('Quiet'),
      row('Switched off', { enabled: false, enrollment_counts: { active: 4 } }),
      row('Empty', { step_count: 0, has_local_content: false }),
      row('Unwritten', { step_count: 2, has_local_content: false }),
    ] });
    render(<EmailAutomationsPanelV2 />);

    const rows = (await screen.findAllByRole('listitem')).map((item) => ({
      text: item.textContent,
      buttons: within(item).getAllByRole('button').map((b) => b.textContent),
      on: within(item).getByRole('switch').getAttribute('aria-checked'),
    }));
    expect(rows).toEqual([
      { text: 'Running2 people partway throughSendEdit', buttons: ['Send', 'Edit'], on: 'true' },
      { text: 'One waiting1 person partway throughSendEdit', buttons: ['Send', 'Edit'], on: 'true' },
      { text: 'QuietSendEdit', buttons: ['Send', 'Edit'], on: 'true' },
      { text: 'Switched off4 people partway throughEdit', buttons: ['Edit'], on: 'false' },
      { text: 'EmptyNo stepsEdit', buttons: ['Edit'], on: 'true' },
      { text: 'UnwrittenNothing to send yetEdit', buttons: ['Edit'], on: 'true' },
    ]);
    // Nothing above the list, and no stored words in it.
    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/SendGrid|Onboarding|Sent after sign-up/);
  });

  it('opens the Send box for the row whose Send was pressed', async () => {
    stubPanel({ templates: [{ ...TEMPLATE, key: 'other', name: 'Other sequence' }, TEMPLATE] });
    render(<EmailAutomationsPanelV2 />);
    const item = (await screen.findByText('Welcome sequence')).closest('li');
    fireEvent.click(within(item).getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('Send "Welcome sequence"')).toBeInTheDocument();
  });

  // The Send box (look PR, 2026-12-24): the shared dialog around the same
  // safeguards. A segment is sent only as it was counted.
  const CUSTOMER = { id: 'cust-1', firstName: 'Blake', lastName: 'Sample', email: 'blake@example.invalid' };
  const openSendBox = async (extra = {}) => {
    const stub = stubPanel({ writes: {
      'GET /admin/customers?search=blake&suggest=1&view=compact&limit=100&page=1': response({ customers: [CUSTOMER, { ...CUSTOMER, id: 'cust-2', lastName: 'Noaddress', email: null }] }),
      ...extra,
    } });
    render(<EmailAutomationsPanelV2 />);
    fireEvent.click(await screen.findByRole('button', { name: 'Send' }));
    return { ...stub, box: await screen.findByRole('dialog', { name: 'Send "Welcome sequence"' }) };
  };

  it('opens the Send box as a named dialog that Escape closes, with no paragraph under its title', async () => {
    const { box } = await openSendBox();
    expect(box).not.toHaveTextContent(/Enrolls the customer|configured delay|email on file/);
    expect(within(box).getByRole('button', { name: 'One customer' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('sends one customer the sequence and shows the answer; a customer with no address cannot be sent to', async () => {
    const { box, fetchMock } = await openSendBox({
      'POST /admin/automations/templates/welcome/trigger': response({ success: true, enrolled: true, message: 'Welcome sequence — enrolled. Step 1 sends on its configured delay.' }),
    });
    const send = () => within(box).getByRole('button', { name: 'Send' });
    expect(send()).toBeDisabled();
    fireEvent.change(within(box).getByRole('searchbox', { name: 'Search customer by name' }), { target: { value: 'blake' } });
    fireEvent.click(await within(box).findByText('Blake Noaddress'));
    expect(within(box).getByText('No email on file')).toBeInTheDocument();
    expect(send()).toBeDisabled();

    fireEvent.click(within(box).getByRole('button', { name: 'Change' }));
    fireEvent.click(await within(box).findByText('Blake Sample'));
    fireEvent.click(send());
    expect(await within(box).findByRole('status')).toHaveTextContent('Welcome sequence — enrolled. Step 1 sends on its configured delay.');
    expect(sent(fetchMock, 'POST', '/admin/automations/templates/welcome/trigger')).toEqual([{ customerId: 'cust-1' }]);
  });

  it('sends a segment only as it was counted: a changed segment needs a new count', async () => {
    const { box, fetchMock } = await openSendBox({
      'POST /admin/automations/templates/welcome/segment-preview': response({ count: 5, cap: 500, overCap: false }),
      'POST /admin/automations/templates/welcome/segment-send': response({ success: true, message: 'Enrolled 5 customers.' }),
    });
    const sends = () => sent(fetchMock, 'POST', '/admin/automations/templates/welcome/segment-send');
    fireEvent.click(within(box).getByRole('button', { name: 'Segment' }));
    fireEvent.click(within(box).getByRole('button', { name: 'Count' }));
    expect(await within(box).findByRole('button', { name: 'Send to 5 customers' })).toBeInTheDocument();

    // Another location: the count is void, so there is nothing to send until it is counted again.
    fireEvent.change(within(box).getByLabelText('Location'), { target: { value: 'venice' } });
    await waitFor(() => expect(within(box).queryByRole('button', { name: 'Send to 5 customers' })).not.toBeInTheDocument());
    expect(sends()).toEqual([]);

    fireEvent.click(within(box).getByRole('button', { name: 'Count' }));
    fireEvent.click(await within(box).findByRole('button', { name: 'Send to 5 customers' }));
    expect(await within(box).findByRole('status')).toHaveTextContent('Enrolled 5 customers.');
    expect(sends()).toEqual([{ segment: { scope: 'customers', locationId: 'venice' }, expectedCount: 5 }]);
    expect(sent(fetchMock, 'POST', '/admin/automations/templates/welcome/segment-preview')).toEqual([
      { segment: { scope: 'customers' } },
      { segment: { scope: 'customers', locationId: 'venice' } },
    ]);
  });

  it('says the list could not load instead of showing an empty one, and Retry loads it', async () => {
    const { fetchMock } = stubPanel({ writes: { 'GET /admin/automations/templates': vi.fn()
      .mockReturnValueOnce(response({ error: 'down' }, false, 500))
      .mockReturnValue(response({ templates: [TEMPLATE] })) } });
    render(<EmailAutomationsPanelV2 />);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not load automations.');
    expect(screen.queryByText('Welcome sequence')).not.toBeInTheDocument();

    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Welcome sequence')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('asks before turning on a sequence people are partway through, and only a yes turns it on', async () => {
    const { fetchMock } = stubPanel({ templates: [WAITING] });
    render(<EmailAutomationsPanelV2 />);

    fireEvent.click(await screen.findByRole('switch', { name: 'Welcome sequence' }));
    const question = await screen.findByRole('dialog', { name: 'Confirmation' });
    expect(question).toHaveTextContent(QUESTION);
    fireEvent.click(within(question).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(sent(fetchMock, 'PUT', SWITCH_PATH)).toEqual([]);

    fireEvent.click(screen.getByRole('switch', { name: 'Welcome sequence' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Confirmation' })).getByRole('button', { name: 'Turn on' }));
    await waitFor(() => expect(sent(fetchMock, 'PUT', SWITCH_PATH)).toEqual([{ enabled: true }]));
  });

  it('asks nothing to turn a sequence off, or on when nobody is partway through', async () => {
    const { fetchMock, setList } = stubPanel();
    const { unmount } = render(<EmailAutomationsPanelV2 />);
    fireEvent.click(await screen.findByRole('switch', { name: 'Welcome sequence' }));
    await waitFor(() => expect(sent(fetchMock, 'PUT', SWITCH_PATH)).toEqual([{ enabled: false }]));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    unmount();

    setList([{ ...WAITING, enrollment_counts: {} }]);
    render(<EmailAutomationsPanelV2 />);
    fireEvent.click(await screen.findByRole('switch', { name: 'Welcome sequence' }));
    await waitFor(() => expect(sent(fetchMock, 'PUT', SWITCH_PATH)).toEqual([{ enabled: false }, { enabled: true }]));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('drops a yes when the list changed while the question was open', async () => {
    const OTHER = { ...TEMPLATE, key: 'renewal', name: 'Renewal sequence', enrollment_counts: {} };
    let finishOther;
    const { fetchMock, setList } = stubPanel({
      templates: [OTHER, WAITING],
      writes: { 'PUT /admin/automations/templates/renewal': () => new Promise((resolve) => { finishOther = resolve; }) },
    });
    render(<EmailAutomationsPanelV2 />);

    fireEvent.click(await screen.findByRole('switch', { name: 'Renewal sequence' }));
    fireEvent.click(screen.getByRole('switch', { name: 'Welcome sequence' }));
    const question = await screen.findByRole('dialog', { name: 'Confirmation' });

    setList([{ ...OTHER, enabled: false }, { ...WAITING, enrollment_counts: { active: 5 } }]);
    finishOther(response({}));
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Renewal sequence' })).toHaveAttribute('aria-checked', 'false'));

    fireEvent.click(within(question).getByRole('button', { name: 'Turn on' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The list changed while you were asked. Nothing was turned on.');
    expect(sent(fetchMock, 'PUT', SWITCH_PATH)).toEqual([]);
  });

  it('says in plain words when a sequence could not be switched', async () => {
    stubPanel({ writes: { [`PUT ${SWITCH_PATH}`]: response({ error: 'relation "x" does not exist' }, false, 500) } });
    render(<EmailAutomationsPanelV2 />);
    fireEvent.click(await screen.findByRole('switch', { name: 'Welcome sequence' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not turn Welcome sequence off. Try again.');
    expect(alert).not.toHaveTextContent('relation');
  });

  it.each([
    [[{ sent: true }, { sent: true }], 'status', 'Sent 2 test emails to contact@wavespestcontrol.com.'],
    [[{ sent: true }, { sent: false, error: 'x' }, { skipped: 'empty' }], 'alert',
      'Sent 1 test email to contact@wavespestcontrol.com. 1 step could not be sent. 1 step has no content yet.'],
    [[{ sent: false, error: 'x' }, { sent: false, error: 'y' }], 'alert', 'Nothing was sent. 2 steps could not be sent.'],
    [[{ skipped: 'empty' }], 'alert', 'Nothing was sent. 1 step has no content yet.'],
  ])('says what a test send did: %j', async (results, role, text) => {
    stubPanel({ writes: { 'POST /admin/automations/templates/welcome/test': response({ results }) } });
    render(<EmailAutomationsPanelV2 />);
    await openEditor();
    const dialog = await screen.findByRole('dialog', { name: 'Welcome sequence' });
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Send test' }));
    const line = await within(dialog).findByText(text);
    expect(line.closest(`[role="${role}"]`)).not.toBeNull();
  });

  it('refuses a blank delay instead of saving it as 0, and saves the hours typed', async () => {
    const { fetchMock } = stubPanel({ detail: { ...DETAIL, steps: [{ ...DETAIL.steps[0], delay_hours: 24 }] } });
    render(<EmailAutomationsPanelV2 />);
    await openEditor();
    const dialog = await screen.findByRole('dialog', { name: 'Welcome sequence' });
    const delay = await within(dialog).findByRole('textbox', { name: 'Delay in hours' });
    expect(delay).toHaveValue('24');

    for (const refused of ['', '  ', '-5', '1.5', 'soon']) {
      fireEvent.change(delay, { target: { value: refused } });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
      expect(within(dialog).getByText('Enter the delay in whole hours, 0 or more.')).toBeInTheDocument();
    }
    expect(sent(fetchMock, 'PUT', '/admin/automations/steps/step-1')).toEqual([]);
    expect(within(dialog).getByText('24 hours after the start')).toBeInTheDocument();

    fireEvent.change(delay, { target: { value: '48' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await within(dialog).findByText('Saved.');
    expect(sent(fetchMock, 'PUT', '/admin/automations/steps/step-1')).toMatchObject([{ delayHours: 48 }]);
  });

  it('says when the steps could not be reloaded after a change', async () => {
    const detail = vi.fn().mockReturnValueOnce(response(DETAIL)).mockReturnValue(response({ error: 'down' }, false, 500));
    stubPanel({ writes: { 'GET /admin/automations/templates/welcome': detail } });
    render(<EmailAutomationsPanelV2 />);
    await openEditor();
    const dialog = await screen.findByRole('dialog', { name: 'Welcome sequence' });
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Save' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Could not reload the steps. Close and reopen this window.');
    expect(within(dialog).getByText('Saved.')).toBeInTheDocument();
    expect(within(dialog).getByDisplayValue('Hello there')).toBeInTheDocument();
  });

  it('holds the AI draft box open while a draft is on its way, so the draft cannot land on top of hand edits', async () => {
    let land;
    stubPanel({ writes: {
      'POST /admin/automations/draft-ai': () => new Promise((resolve) => { land = () => resolve(response({ draft: { subject: 'Drafted subject' } })); }),
    } });
    render(<EmailAutomationsPanelV2 />);
    await openEditor();
    const editor = await screen.findByRole('dialog', { name: 'Welcome sequence' });
    fireEvent.click(await within(editor).findByRole('button', { name: 'Draft' }));
    const box = await screen.findByRole('dialog', { name: 'Draft with AI' });
    fireEvent.change(within(box).getByLabelText('What should this email say?'), { target: { value: 'Thank them for signing up' } });
    fireEvent.click(within(box).getByRole('button', { name: 'Draft' }));
    await waitFor(() => expect(within(box).getByRole('button', { name: 'Cancel' })).toBeDisabled());

    // Before: Escape closed the box, and the draft still replaced the step's words when it landed.
    fireEvent.keyDown(document.activeElement, { key: 'Escape' });
    expect(screen.getByRole('dialog', { name: 'Draft with AI' })).toBeInTheDocument();

    land();
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Draft with AI' })).not.toBeInTheDocument());
    expect(within(editor).getByLabelText('Subject')).toHaveValue('Drafted subject');
  });

  it('adds one step when Add step is pressed twice', async () => {
    let finishAdd;
    const { fetchMock } = stubPanel({ writes: {
      'POST /admin/automations/templates/welcome/steps': () => new Promise((resolve) => { finishAdd = resolve; }),
    } });
    render(<EmailAutomationsPanelV2 />);
    await openEditor();
    const dialog = await screen.findByRole('dialog', { name: 'Welcome sequence' });
    const add = await within(dialog).findByRole('button', { name: 'Add step' });
    fireEvent.click(add);
    fireEvent.click(add);
    expect(add).toBeDisabled();
    finishAdd(response({}));
    await waitFor(() => expect(add).not.toBeDisabled());
    expect(sent(fetchMock, 'POST', '/admin/automations/templates/welcome/steps')).toHaveLength(1);
  });
});
