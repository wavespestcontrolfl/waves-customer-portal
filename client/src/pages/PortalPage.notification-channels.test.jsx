// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../utils/api', () => ({ default: {
  // Billing mounts Home's add-a-service card (owner 2026-11-21).
  getPropertyRecommendations: vi.fn(async () => ({ available: false })),
  getSchedule: vi.fn(), getNotificationPrefs: vi.fn(), getPropertyNotificationPrefs: vi.fn(),
  getCustomerPushStatus: vi.fn(), updateNotificationPrefs: vi.fn(),
  getPayments: vi.fn(), getBalance: vi.fn(), getCards: vi.fn(), getAutopay: vi.fn(),
} }));

import api from '../utils/api';
import { BillingTab, ScheduleTab } from './PortalPage';

const customer = { id: 'qa-app', firstName: 'QA', phone: '9415550142', email: 'qa@example.invalid', property: {} };
let prefs;
const reminder72 = () => screen.getByRole('combobox', { name: 'Delivery method for 3-day reminder' });
const reminder24 = () => screen.getByRole('combobox', { name: 'Delivery method for Day-before reminder' });
const billingSelect = (label) => screen.getByRole('combobox', { name: `Delivery method for ${label.toLowerCase()}` });
const billingOption = (label, choice) => within(billingSelect(label)).getByRole('option', { name: choice, exact: true });

beforeEach(() => {
  vi.clearAllMocks();
  prefs = { appPreferencesAvailable: true, pushEnabled: true, serviceReminder72h: true,
    serviceReminder24h: true, serviceReminder72hChannel: 'sms', serviceReminder24hChannel: 'sms',
    smsEnabled: false, emailEnabled: false,
    billingChannelsAvailable: true,
    invoiceChannels: ['sms'], paymentIssueChannels: ['sms'],
    billingReminderChannels: ['sms'], paymentConfirmationChannels: ['sms'],
  };
  api.getSchedule.mockResolvedValue({ upcoming: [] });
  api.getNotificationPrefs.mockImplementation(async () => ({ ...prefs }));
  api.getPropertyNotificationPrefs.mockResolvedValue({ properties: [] });
  api.getCustomerPushStatus.mockResolvedValue({ available: true, enabled: true, registered: true, fresh: true });
  api.getPayments.mockResolvedValue({ payments: [] });
  api.getBalance.mockResolvedValue({ currentBalance: 0 });
  api.getCards.mockResolvedValue({ cards: [] });
  api.getAutopay.mockResolvedValue({ state: 'disabled' });
  api.updateNotificationPrefs.mockImplementation(async (changes) => {
    prefs = { ...prefs, ...changes };
    return { success: true, preferences: prefs };
  });
});
afterEach(cleanup);

it('offers App on both reminder rows and saves each existing channel field', async () => {
  render(<ScheduleTab settingsView="reminders" customer={customer} onRequestVisit={() => {}} />);
  await screen.findByText('Your Waves app is connected.');
  for (const select of [reminder72(), reminder24()]) {
    expect(within(select).getByRole('option', { name: 'App', exact: true })).toBeEnabled();
    expect(within(select).queryByRole('option', { name: 'App first' })).not.toBeInTheDocument();
  }
  fireEvent.change(reminder72(), { target: { value: 'push' } });
  await waitFor(() => expect(reminder72()).toBeEnabled());
  fireEvent.change(reminder24(), { target: { value: 'push' } });
  await waitFor(() => expect(api.updateNotificationPrefs.mock.calls).toEqual([
    [{ serviceReminder72hChannel: 'push' }], [{ serviceReminder24hChannel: 'push' }],
  ]));
  expect(reminder72()).toHaveValue('push');
  expect(reminder24()).toHaveValue('push');
});

it('uses one delivery control for optional reports and weather alerts, retaining the report channel when off', async () => {
  prefs = { ...prefs, serviceCompleted: true, serviceCompleteChannel: 'push', weatherAlerts: true };
  render(<ScheduleTab settingsView="reminders" customer={customer} onRequestVisit={() => {}} />);
  const reports = await screen.findByRole('combobox', { name: 'Delivery method for Service reports' });
  const weather = screen.getByRole('combobox', { name: 'Delivery method for Weather & property alerts' });
  await waitFor(() => expect(within(reports).getByRole('option', { name: 'App', exact: true })).toBeEnabled());
  expect(screen.queryByRole('switch', { name: 'Service reports', exact: true })).not.toBeInTheDocument();
  expect(screen.queryByRole('switch', { name: 'Weather & property alerts', exact: true })).not.toBeInTheDocument();
  expect(within(reports).getAllByRole('option').map(option => option.textContent)).toEqual(['Text', 'App', 'Off']);
  expect(within(weather).getAllByRole('option').map(option => option.textContent)).toEqual(['App', 'Off']);

  fireEvent.change(reports, { target: { value: 'off' } });
  await waitFor(() => expect(reports).toBeEnabled());
  expect(reports).toHaveValue('off');
  expect(prefs).toMatchObject({ serviceCompleted: false, serviceCompleteChannel: 'push' });
  fireEvent.change(reports, { target: { value: 'sms' } });
  await waitFor(() => expect(reports).toBeEnabled());
  expect(reports).toHaveValue('sms');
  expect(prefs).toMatchObject({ serviceCompleted: true, serviceCompleteChannel: 'sms' });

  fireEvent.change(weather, { target: { value: 'off' } });
  await waitFor(() => expect(weather).toBeEnabled());
  expect(weather).toHaveValue('off');
  fireEvent.change(weather, { target: { value: 'push' } });
  await waitFor(() => expect(weather).toBeEnabled());
  expect(weather).toHaveValue('push');
  expect(api.updateNotificationPrefs.mock.calls).toEqual([
    [{ serviceCompleted: false }],
    [{ serviceCompleteChannel: 'sms', serviceCompleted: true }],
    [{ weatherAlerts: false }],
    [{ weatherAlerts: true }],
  ]);
  expect(prefs).toMatchObject({ smsEnabled: false, emailEnabled: false });
});

it.each(['offline', 'ignored'])('restores optional report and weather choices after an %s save', async (failure) => {
  const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    prefs = { ...prefs, serviceCompleted: false, serviceCompleteChannel: 'push', weatherAlerts: true };
    api.updateNotificationPrefs.mockImplementation(async () => {
      if (failure === 'offline') throw new Error('offline');
      return { success: true, preferences: { ...prefs } };
    });
    render(<ScheduleTab settingsView="reminders" customer={customer} onRequestVisit={() => {}} />);
    const reports = await screen.findByRole('combobox', { name: 'Delivery method for Service reports' });
    const weather = screen.getByRole('combobox', { name: 'Delivery method for Weather & property alerts' });
    fireEvent.change(reports, { target: { value: 'sms' } });
    await waitFor(() => expect(reports).toBeEnabled());
    expect(reports).toHaveValue('off');
    fireEvent.change(weather, { target: { value: 'off' } });
    await waitFor(() => expect(weather).toBeEnabled());
    expect(weather).toHaveValue('push');
    expect(prefs).toMatchObject({ serviceCompleted: false, serviceCompleteChannel: 'push', weatherAlerts: true });
  } finally { errorLog.mockRestore(); }
});

it('keeps a stored App report choice visible without offering a new App choice on an unavailable device', async () => {
  prefs = { ...prefs, serviceCompleted: true, serviceCompleteChannel: 'push' };
  api.getCustomerPushStatus.mockResolvedValue({ available: true, enabled: true, registered: true, fresh: false });
  render(<ScheduleTab settingsView="reminders" customer={customer} onRequestVisit={() => {}} />);
  const reports = await screen.findByRole('combobox', { name: 'Delivery method for Service reports' });
  expect(reports).toHaveValue('push');
  expect(within(reports).getByRole('option', { name: 'App', exact: true })).toBeDisabled();
  expect(within(reports).getByRole('option', { name: 'Off', exact: true })).toBeEnabled();
  fireEvent.change(reports, { target: { value: 'off' } });
  await waitFor(() => expect(reports).toBeEnabled());
  expect(reports).toHaveValue('off');
  expect(prefs.serviceCompleteChannel).toBe('push');
});

it('scopes the visit App shortcut away from billing without enabling a muted category or text/email', async () => {
  prefs.serviceReminder72h = false;
  render(<ScheduleTab settingsView="reminders" customer={customer} onRequestVisit={() => {}} />);
  const more = await screen.findByRole('button', { name: 'More settings' });
  expect(screen.queryByRole('button', { name: 'Use app for visit updates' })).not.toBeInTheDocument();
  fireEvent.click(more);
  expect(api.updateNotificationPrefs).not.toHaveBeenCalled();
  expect(screen.queryByRole('switch', { name: 'App notifications for my account' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Turn on' })).not.toBeInTheDocument();
  const shortcut = await screen.findByRole('button', { name: 'Use app for visit updates' });
  await waitFor(() => expect(shortcut).toBeEnabled());
  fireEvent.click(shortcut);
  await waitFor(() => expect(reminder24()).toHaveValue('push'));
  expect(screen.queryByRole('button', { name: 'Use app for visit updates' })).not.toBeInTheDocument();
  expect(api.updateNotificationPrefs).toHaveBeenCalledWith({
    appointmentConfirmationChannel: 'push', serviceReminder72hChannel: 'push', serviceReminder24hChannel: 'push',
    enRouteChannel: 'push', techArrivedChannel: 'push', serviceCompleteChannel: 'push', requestChannel: 'push',
  });
  expect(screen.getByRole('switch', { name: '3-day reminder', exact: true })).toHaveAttribute('aria-checked', 'false');
  expect(prefs).toMatchObject({ serviceReminder72h: false, smsEnabled: false, emailEnabled: false });
});

it.each([
  ['Email', ['email']], ['Text', ['sms']], ['App', ['push']],
  ['Both', ['email', 'sms']], ['App + email', ['email', 'push']],
  // Stored mixes outside the dropdown list stay shown as their own entry.
  ['Text + App', ['sms', 'push']], ['Email + Text + App', ['email', 'sms', 'push']],
])('renders the %s billing channel choice', async (label, channels) => {
  prefs.invoiceChannels = channels;
  render(<BillingTab customer={customer} />);
  await screen.findByRole('combobox', { name: 'Delivery method for invoices' });
  expect(billingOption('Invoices', label).selected).toBe(true);
});

it('keeps the scalar delivery controls for an older server without the array capability', async () => {
  prefs.billingChannelsAvailable = false;
  render(<BillingTab customer={customer} />);
  expect(await screen.findByRole('combobox', { name: 'Delivery method for invoices' })).toBeInTheDocument();
  expect(screen.getByRole('combobox', { name: 'Delivery method for billing reminders' })).toBeInTheDocument();
  expect(screen.queryByRole('combobox', { name: 'Delivery method for payment receipts' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument();
});

// The scalar form sends its receipt channel only on a save where the customer changed the selector, with a
// mark. The server writes an App value from this form only with that mark (routes/notifications.js
// dropLegacyReceiptAppEcho).
it('sends and marks a scalar receipt choice only on a save where the customer changed the selector', async () => {
  prefs.billingChannelsAvailable = false;
  prefs.paymentConfirmationChannel = 'sms';
  prefs.receiptChannelEditMark = true;
  render(<BillingTab customer={customer} />);
  const select = await screen.findByRole('combobox', { name: 'Delivery method for payment confirmations' });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(api.updateNotificationPrefs).toHaveBeenCalledTimes(1));
  expect(api.updateNotificationPrefs.mock.calls[0][0]).toMatchObject({ billingEmail: '', billingReminderChannel: 'sms' });
  expect(api.updateNotificationPrefs.mock.calls[0][0]).not.toHaveProperty('paymentConfirmationChannel');
  expect(api.updateNotificationPrefs.mock.calls[0][0]).not.toHaveProperty('paymentConfirmationChannelEdited');
  await waitFor(() => expect(within(select).getByRole('option', { name: 'App', exact: true })).not.toBeDisabled());
  fireEvent.change(select, { target: { value: 'push' } });
  fireEvent.click(await screen.findByRole('button', { name: /^(Save|Saved)$/ }));
  await waitFor(() => expect(api.updateNotificationPrefs).toHaveBeenCalledTimes(2));
  expect(api.updateNotificationPrefs.mock.calls[1][0]).toMatchObject({ paymentConfirmationChannel: 'push', paymentConfirmationChannelEdited: true });
  // The change covers one save: the next untouched save sends neither the channel nor the mark.
  fireEvent.click(await screen.findByRole('button', { name: /^(Save|Saved)$/ }));
  await waitFor(() => expect(api.updateNotificationPrefs).toHaveBeenCalledTimes(3));
  expect(api.updateNotificationPrefs.mock.calls[2][0]).not.toHaveProperty('paymentConfirmationChannel');
  expect(api.updateNotificationPrefs.mock.calls[2][0]).not.toHaveProperty('paymentConfirmationChannelEdited');
  expect(select).toHaveValue('push');
});

// Two tabs. The other tab changed the stored receipt channel after this one loaded.
it.each([
  ['Text', 'sms', 'push'],
  ['App', 'push', 'sms'],
])('an untouched scalar save from a tab that shows %s leaves the stored receipt channel alone and then shows it', async (_label, shown, stored) => {
  prefs.billingChannelsAvailable = false;
  prefs.paymentConfirmationChannel = shown;
  prefs.receiptChannelEditMark = true;
  render(<BillingTab customer={customer} />);
  const select = await screen.findByRole('combobox', { name: 'Delivery method for payment confirmations' });
  await waitFor(() => expect(select).toHaveValue(shown));
  prefs.paymentConfirmationChannel = stored;
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(api.updateNotificationPrefs).toHaveBeenCalledTimes(1));
  expect(api.updateNotificationPrefs.mock.calls[0][0]).not.toHaveProperty('paymentConfirmationChannel');
  await screen.findByRole('button', { name: 'Saved', exact: true });
  expect(select).toHaveValue(stored);
  expect(prefs.paymentConfirmationChannel).toBe(stored);
});

// With no deliverable email an Email receipt choice is locked to Text, and that lock is saved.
it('still saves Text for a scalar receipt Email choice that has no deliverable email', async () => {
  prefs.billingChannelsAvailable = false;
  prefs.paymentConfirmationChannel = 'email';
  render(<BillingTab customer={{ ...customer, email: '' }} />);
  const select = await screen.findByRole('combobox', { name: 'Delivery method for payment confirmations' });
  await waitFor(() => expect(select).toHaveValue('sms'));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(api.updateNotificationPrefs).toHaveBeenCalledTimes(1));
  expect(api.updateNotificationPrefs.mock.calls[0][0]).toMatchObject({ paymentConfirmationChannel: 'sms' });
  expect(api.updateNotificationPrefs.mock.calls[0][0]).not.toHaveProperty('paymentConfirmationChannelEdited');
});

// An older server's schema rejects an unknown key and would fail the whole billing save.
it('never sends the receipt mark to a server that did not say it accepts it', async () => {
  prefs.billingChannelsAvailable = false;
  prefs.paymentConfirmationChannel = 'sms';
  render(<BillingTab customer={customer} />);
  const select = await screen.findByRole('combobox', { name: 'Delivery method for payment confirmations' });
  await waitFor(() => expect(within(select).getByRole('option', { name: 'App', exact: true })).not.toBeDisabled());
  fireEvent.change(select, { target: { value: 'push' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(api.updateNotificationPrefs).toHaveBeenCalledTimes(1));
  expect(api.updateNotificationPrefs.mock.calls[0][0]).toMatchObject({ paymentConfirmationChannel: 'push' });
  expect(api.updateNotificationPrefs.mock.calls[0][0]).not.toHaveProperty('paymentConfirmationChannelEdited');
});

// The page loaded from a server that offered no mark, so its App pick goes unmarked and the server drops it.
it('does not show Saved for a receipt App pick the server did not store, and the next pick carries the mark', async () => {
  prefs.billingChannelsAvailable = false;
  prefs.paymentConfirmationChannel = 'sms';
  render(<BillingTab customer={customer} />);
  const select = await screen.findByRole('combobox', { name: 'Delivery method for payment confirmations' });
  await waitFor(() => expect(within(select).getByRole('option', { name: 'App', exact: true })).not.toBeDisabled());
  api.updateNotificationPrefs.mockImplementationOnce(async (changes) => {
    const stored = { ...changes };
    delete stored.paymentConfirmationChannel;
    prefs = { ...prefs, ...stored, receiptChannelEditMark: true };
    return { success: true, preferences: prefs };
  });
  fireEvent.change(select, { target: { value: 'push' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(select).toHaveValue('sms'));
  expect(api.updateNotificationPrefs.mock.calls[0][0]).not.toHaveProperty('paymentConfirmationChannelEdited');
  expect(screen.queryByRole('button', { name: 'Saved', exact: true })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument();
  fireEvent.change(select, { target: { value: 'push' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(api.updateNotificationPrefs).toHaveBeenCalledTimes(2));
  expect(api.updateNotificationPrefs.mock.calls[1][0]).toMatchObject({ paymentConfirmationChannel: 'push', paymentConfirmationChannelEdited: true });
  await screen.findByRole('button', { name: 'Saved', exact: true });
  expect(select).toHaveValue('push');
});

// A choice made while an earlier save is in flight would lose its mark when that save returns.
it('locks the scalar receipt selector while a billing save is in flight', async () => {
  prefs.billingChannelsAvailable = false;
  prefs.paymentConfirmationChannel = 'sms';
  prefs.receiptChannelEditMark = true;
  render(<BillingTab customer={customer} />);
  const select = await screen.findByRole('combobox', { name: 'Delivery method for payment confirmations' });
  await waitFor(() => expect(within(select).getByRole('option', { name: 'App', exact: true })).not.toBeDisabled());
  let finish;
  api.updateNotificationPrefs.mockImplementationOnce((changes) => new Promise((resolve) => {
    finish = () => { prefs = { ...prefs, ...changes }; resolve({ success: true, preferences: prefs }); };
  }));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(select).toBeDisabled());
  finish();
  await waitFor(() => expect(select).not.toBeDisabled());
  fireEvent.change(select, { target: { value: 'push' } });
  fireEvent.click(await screen.findByRole('button', { name: /^(Save|Saved)$/ }));
  await waitFor(() => expect(api.updateNotificationPrefs).toHaveBeenCalledTimes(2));
  expect(api.updateNotificationPrefs.mock.calls[1][0]).toMatchObject({ paymentConfirmationChannel: 'push', paymentConfirmationChannelEdited: true });
});

it('opens the payment methods section after loading an App action destination', async () => {
  const scroll = vi.fn();
  const previous = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = scroll;
  try {
    render(<BillingTab customer={customer} focusPaymentMethods />);
    await waitFor(() => expect(scroll).toHaveBeenCalledWith({ block: 'start' }));
    expect(scroll.mock.instances[0].id).toBe('billing-payment-methods');
  } finally { HTMLElement.prototype.scrollIntoView = previous; }
});

it('saves a billing category the moment it changes and never changes the global text or email opt-outs', async () => {
  render(<BillingTab customer={customer} />);
  await screen.findByRole('combobox', { name: 'Delivery method for invoices' });
  expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  fireEvent.change(billingSelect('Invoices'), { target: { value: 'push' } });
  await waitFor(() => expect(api.updateNotificationPrefs).toHaveBeenCalledWith({ invoiceChannels: ['push'] }));
  expect(api.updateNotificationPrefs).toHaveBeenCalledTimes(1);
  expect(billingSelect('Invoices')).toHaveValue('push');
});

it('requires a usable alternative before clearing the only billing email destination', async () => {
  const noAccountEmail = { ...customer, email: '' };
  prefs = { ...prefs, billingEmail: 'billing@example.invalid', emailEnabled: true, smsEnabled: true,
    invoiceChannels: ['email'], paymentIssueChannels: ['email'], billingReminderChannels: ['email'], paymentConfirmationChannels: ['email'] };
  render(<BillingTab customer={noAccountEmail} />);
  await screen.findByRole('combobox', { name: 'Delivery method for invoices' });
  fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(screen.getByRole('alert')).toHaveTextContent(/Add an available Text or App option/);
  expect(api.updateNotificationPrefs).not.toHaveBeenCalled();
  // With the address cleared, an Email choice can't be newly picked.
  expect(billingOption('Invoices', 'Both')).toBeDisabled();
  const labels = ['Invoices', 'Payment problems', 'Billing reminders', 'Payment receipts'];
  for (const label of labels) fireEvent.change(billingSelect(label), { target: { value: 'sms' } });
  await waitFor(() => expect(api.updateNotificationPrefs).toHaveBeenCalledTimes(4));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await screen.findByRole('button', { name: 'Saved', exact: true });
  expect(api.updateNotificationPrefs).toHaveBeenLastCalledWith({ billingEmail: '' });
  expect(prefs).toMatchObject({ invoiceChannels: ['sms'], paymentIssueChannels: ['sms'], billingReminderChannels: ['sms'], paymentConfirmationChannels: ['sms'] });
});

it('never saves a choice that needs an unavailable delivery method', async () => {
  // smsEnabled: false makes Text unavailable.
  render(<BillingTab customer={customer} />);
  await screen.findByRole('combobox', { name: 'Delivery method for invoices' });
  expect(billingOption('Invoices', 'Both')).toBeDisabled();
  expect(billingOption('Invoices', 'App')).toBeEnabled();
  fireEvent.change(billingSelect('Invoices'), { target: { value: 'email+sms' } });
  expect(api.updateNotificationPrefs).not.toHaveBeenCalled();
});

it('rolls a billing choice back when saving fails', async () => {
  prefs.smsEnabled = true;
  prefs.emailEnabled = true;
  render(<BillingTab customer={customer} />);
  await screen.findByRole('combobox', { name: 'Delivery method for invoices' });
  api.updateNotificationPrefs.mockRejectedValueOnce(new Error('offline'));
  fireEvent.change(billingSelect('Invoices'), { target: { value: 'email' } });
  await screen.findByText(/Couldn.t save your billing preferences/);
  expect(billingSelect('Invoices')).toHaveValue('sms');
});

it('rejects an ignored array update and restores the server-confirmed choice', async () => {
  prefs.smsEnabled = true;
  prefs.emailEnabled = true;
  render(<BillingTab customer={customer} />);
  await screen.findByRole('combobox', { name: 'Delivery method for invoices' });
  api.updateNotificationPrefs.mockResolvedValueOnce({ success: true, preferences: { ...prefs } });
  fireEvent.change(billingSelect('Invoices'), { target: { value: 'email' } });
  await screen.findByText(/Couldn.t save your billing preferences/);
  expect(billingSelect('Invoices')).toHaveValue('sms');
});

it('keeps a stored stale App choice until changed and blocks new App choices', async () => {
  prefs.smsEnabled = true;
  prefs.invoiceChannels = ['sms', 'push'];
  api.getCustomerPushStatus.mockResolvedValue({ available: true, enabled: true, registered: true, fresh: false });
  render(<BillingTab customer={customer} />);
  await screen.findByRole('combobox', { name: 'Delivery method for invoices' });
  expect(billingOption('Invoices', 'Text + App').selected).toBe(true);
  expect(billingOption('Billing reminders', 'App')).toBeDisabled();
  fireEvent.change(billingSelect('Invoices'), { target: { value: 'sms' } });
  await waitFor(() => expect(api.updateNotificationPrefs).toHaveBeenCalledWith({ invoiceChannels: ['sms'] }));
});

it('preserves the receipt-text opt-out until the customer explicitly turns it on', async () => {
  prefs.smsEnabled = true;
  prefs.paymentConfirmationSms = false;
  prefs.paymentConfirmationChannels = ['push'];
  render(<BillingTab customer={customer} />);
  await screen.findByRole('combobox', { name: 'Delivery method for payment receipts' });
  expect(billingOption('Payment receipts', 'Text')).toBeDisabled();
  fireEvent.change(billingSelect('Invoices'), { target: { value: 'push' } });
  await waitFor(() => expect(api.updateNotificationPrefs).toHaveBeenCalledTimes(1));
  expect(prefs.paymentConfirmationSms).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Turn on receipt texts' }));
  await waitFor(() => expect(api.updateNotificationPrefs).toHaveBeenLastCalledWith({ paymentConfirmationSms: true }));
  await waitFor(() => expect(billingOption('Payment receipts', 'Text')).toBeEnabled());
  fireEvent.change(billingSelect('Payment receipts'), { target: { value: 'sms' } });
  await waitFor(() => expect(prefs).toMatchObject({ paymentConfirmationSms: true, paymentConfirmationChannels: ['sms'] }));
});

it('a rejected receipt-text opt-in leaves the existing opt-out visible', async () => {
  prefs.smsEnabled = true;
  prefs.paymentConfirmationSms = false;
  prefs.paymentConfirmationChannels = ['push'];
  render(<BillingTab customer={customer} />);
  api.updateNotificationPrefs.mockRejectedValueOnce(new Error('offline'));
  fireEvent.click(await screen.findByRole('button', { name: 'Turn on receipt texts' }));
  await screen.findByRole('alert');
  expect(billingOption('Payment receipts', 'Text')).toBeDisabled();
  expect(screen.getByText('Text receipts are off.')).toBeInTheDocument();
});

it('requires a fresh connected app before selecting App for reminders', async () => {
  api.getCustomerPushStatus.mockResolvedValue({ available: true, enabled: true, registered: true, fresh: false });
  render(<ScheduleTab settingsView="reminders" customer={customer} onRequestVisit={() => {}} />);
  await screen.findByText('Open the Waves app to refresh its connection.');
  fireEvent.click(screen.getByRole('button', { name: 'More settings' }));
  expect(within(reminder72()).getByRole('option', { name: 'App', exact: true })).toBeDisabled();
  expect(within(reminder24()).getByRole('option', { name: 'App', exact: true })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Use app for visit updates' })).toBeDisabled();
});

it('says an alert that does not arrive is texted only when the server promises it and a visit alert uses the app', async () => {
  const line = 'If an alert doesn’t reach your phone, we’ll text you.';
  const show = async (over) => {
    prefs = { ...prefs, appBackupTexts: undefined, serviceReminder24hChannel: 'push', ...over };
    const view = render(<ScheduleTab settingsView="reminders" customer={customer} onRequestVisit={() => {}} />);
    await screen.findByRole('button', { name: 'More settings' });
    const shown = screen.queryByText(line) !== null;
    view.unmount();
    return shown;
  };
  expect(await show({})).toBe(false);
  expect(await show({ appBackupTexts: true })).toBe(true);
  expect(await show({ appBackupTexts: true, serviceReminder24hChannel: 'sms' })).toBe(false);
});

it('keeps the all-phones off control under More settings', async () => {
  render(<ScheduleTab settingsView="reminders" customer={customer} onRequestVisit={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: 'More settings' }));
  fireEvent.click(screen.getByRole('button', { name: 'Turn off on all phones' }));
  await waitFor(() => expect(api.updateNotificationPrefs).toHaveBeenCalledWith({ pushEnabled: false }));
});

it('offers a way back on when app notifications were turned off for the account', async () => {
  prefs.pushEnabled = false;
  render(<ScheduleTab settingsView="reminders" customer={customer} onRequestVisit={() => {}} />);
  await screen.findByText('App alerts are off on all phones');
  fireEvent.click(screen.getByRole('button', { name: 'Turn on' }));
  await waitFor(() => expect(api.updateNotificationPrefs).toHaveBeenCalledWith({ pushEnabled: true }));
});

it('keeps the existing reminder options when app preferences are unavailable', async () => {
  prefs.appPreferencesAvailable = false;
  render(<ScheduleTab settingsView="reminders" customer={customer} onRequestVisit={() => {}} />);
  await screen.findByRole('combobox', { name: 'Delivery method for 3-day reminder' });
  expect(within(reminder72()).queryByRole('option', { name: 'App', exact: true })).not.toBeInTheDocument();
  expect(within(reminder24()).queryByRole('option', { name: 'App', exact: true })).not.toBeInTheDocument();
  expect(api.getCustomerPushStatus).not.toHaveBeenCalled();
});

it('reveals help for every service notification without changing preferences', async () => {
  render(<ScheduleTab settingsView="reminders" customer={customer} onRequestVisit={() => {}} />);
  await screen.findByRole('combobox', { name: 'Delivery method for request updates' });
  const explanations = [
    ['Appointment updates', 'Bookings, changes and cancellations'],
    ['3-day reminder', 'A reminder three days before your visit'],
    ['Day-before reminder', 'A reminder the day before your visit'],
    ['On the way', 'Live technician tracking'],
    ['Technician arrival', 'An alert when your technician reaches the property'],
    ['Service reports', 'Choose text or app alerts; app may fall back to text. Off stops all report notifications, including emails. Reports remain in Documents.'],
    ['Weather & property alerts', 'Rain and lawn advisories in the app. Choose Off to stop these alerts.'],
    ['Request updates', 'Updates when your service request is received or changes'],
  ];
  for (const [label, description] of explanations) {
    const summary = screen.getByText(label, { selector: 'summary span' }).closest('summary');
    const details = summary.closest('details');
    expect(details).not.toHaveAttribute('open');
    fireEvent.click(summary);
    expect(details).toHaveAttribute('open');
    expect(screen.getByText(description)).toBeVisible();
  }
  expect(api.updateNotificationPrefs).not.toHaveBeenCalled();
});


it('saves Request updates to App and restores Email after a failed save', async () => {
  prefs.requestChannel = 'email';
  render(<ScheduleTab settingsView="reminders" customer={customer} onRequestVisit={() => {}} />);
  const select = await screen.findByRole('combobox', { name: 'Delivery method for request updates' });
  await waitFor(() => expect(within(select).getByRole('option', { name: 'App', exact: true })).toBeEnabled());
  api.updateNotificationPrefs.mockRejectedValueOnce(new Error('offline'));
  fireEvent.change(select, { target: { value: 'push' } });
  await waitFor(() => expect(select).toHaveValue('email'));
  fireEvent.change(select, { target: { value: 'push' } });
  await waitFor(() => expect(prefs.requestChannel).toBe('push'));
  expect(api.updateNotificationPrefs).toHaveBeenLastCalledWith({ requestChannel: 'push' });
});


it('does not show an unconfirmed Request updates opt-out during gate rollback', async () => {
  prefs.requestChannel = 'push';
  render(<ScheduleTab settingsView="reminders" customer={customer} onRequestVisit={() => {}} />);
  const select = await screen.findByRole('combobox', { name: 'Delivery method for request updates' });
  api.updateNotificationPrefs.mockResolvedValueOnce({ success: true, preferences: { appPreferencesAvailable: false } });
  fireEvent.change(select, { target: { value: 'email' } });
  await waitFor(() => expect(select).toHaveValue('push'));
});

it('blocks invalid billing email before saving and accepts a corrected address', async () => {
  prefs.billingEmail = 'existing@example.com';
  render(<BillingTab customer={customer} />);
  const field = await screen.findByRole('textbox', { name: 'Billing email', exact: true });
  fireEvent.change(field, { target: { value: 'invalid-email' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(field.validity.typeMismatch).toBe(true);
  expect(api.updateNotificationPrefs).not.toHaveBeenCalled();
  fireEvent.change(field, { target: { value: 'corrected@example.com' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await screen.findByRole('button', { name: 'Saved', exact: true });
  expect(api.updateNotificationPrefs).toHaveBeenCalledWith(expect.objectContaining({ billingEmail: 'corrected@example.com' }));
});
