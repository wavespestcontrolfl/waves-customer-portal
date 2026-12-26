// @vitest-environment jsdom
// Contact session (GATE_CONTACT_LOGIN): /auth/me reports actor.kind
// 'contact' for an on-location contact signed in with their own number. The
// Visits tab keeps the schedule READ but renders no Confirm / Reschedule /
// Request control (owner 2026-10-20: view only), never reads the holder's
// preference routes (they answer 403), and shows the contact's OWN
// notification card instead — choices that only narrow, with the holder's
// account-wide off locked, and a consent statement before texts turn on.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../utils/api', () => ({
  default: {
    getSchedule: vi.fn(),
    getNotificationPrefs: vi.fn(),
    getPropertyNotificationPrefs: vi.fn(),
    updatePropertyNotificationPrefs: vi.fn(),
    getReminderContacts: vi.fn(),
    getContactNotificationPrefs: vi.fn(),
    updateContactNotificationPrefs: vi.fn(),
    getNextService: vi.fn(),
    getServices: vi.fn(),
    getStationMap: vi.fn(),
    getTermiteBond: vi.fn(),
    getTermiteAnnualPlan: vi.fn(),
    getLawnHealth: vi.fn(),
    getRequests: vi.fn(),
    getCustomerPushStatus: vi.fn(),
    getPayments: vi.fn(),
    getBalance: vi.fn(),
    getCards: vi.fn(),
    getAutopay: vi.fn(),
    getPropertyRecommendations: vi.fn(),
    oneTapOffers: vi.fn(),
    getPestFrequency: vi.fn(),
    getMovingStatus: vi.fn(),
    getReferrals: vi.fn(),
  },
}));
// The native shell and the device-enrollment hook, so the contact card's
// "Connect this device" ask can be exercised without Capacitor.
const native = vi.hoisted(() => ({ isNativeApp: vi.fn(() => false), enable: vi.fn(), deviceState: 'web' }));
vi.mock('../native/platform', () => ({
  isNativeApp: native.isNativeApp,
  nativePlatform: () => 'web',
  hasSessionToken: () => false,
}));
vi.mock('../hooks/useAppNotifications', () => ({
  default: vi.fn(() => ({ status: null, deviceState: native.deviceState, busy: false, refresh: vi.fn(), enable: native.enable, ready: false })),
}));
const alerts = vi.hoisted(() => ({ showCustomerAlert: vi.fn() }));
vi.mock('../components/brand/CustomerDialogHost', () => ({
  showCustomerAlert: alerts.showCustomerAlert,
  showCustomerConfirm: vi.fn(async () => true),
}));

import api from '../utils/api';
import { BillingTab, DocumentSection, MyPlanTab, ReferTab, ScheduleTab } from './PortalPage';

// No tier on a contact session (the server omits the holder's plan).
const contactCustomer = {
  id: 'cust-1', firstName: 'Sam', lastName: 'Spouse',
  phone: '+19415550202', email: 'sam@example.com', property: {},
  actor: { kind: 'contact', slot: 1, name: 'Sam Spouse', phone: '+19415550202', email: 'sam@example.com', accessLevel: 'view_only' },
};
const fullAccessContactCustomer = {
  ...contactCustomer,
  tier: 'gold',
  monthlyRate: 89,
  autoApplyAccountCredit: false,
  actor: { kind: 'contact', slot: 1, name: 'Taylor Spouse', phone: '+19415550202', email: 'taylor@example.com', accessLevel: 'full_access' },
};
const holderCustomer = { ...contactCustomer, firstName: 'Pat', phone: '+19415550101', tier: 'gold', actor: { kind: 'holder' } };

const contactPrefs = () => ({
  contact: { name: 'Sam Spouse', phone: '+19415550202', email: 'sam@example.com', slot: 1 },
  preferences: {
    appointmentConfirmation: true, serviceReminder72h: false, serviceReminder24h: true, techEnRoute: true, techArrived: true, serviceCompleted: true,
    appointmentConfirmationChannel: 'both', serviceReminder72hChannel: 'both', serviceReminder24hChannel: 'both', enRouteChannel: 'both', techArrivedChannel: 'both', serviceCompleteChannel: 'both',
    smsEnabled: true, emailEnabled: true,
  },
  accountOff: { appointmentConfirmation: false, serviceReminder72h: true, serviceReminder24h: false, techEnRoute: false, techArrived: false, serviceCompleted: false },
  emailAvailable: true,
  reportsWithheld: false,
  consentAttestedAt: null,
  smsOptin: 'pending',
});

const futureDate = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
const upcomingVisit = {
  id: 'svc-1', date: futureDate, serviceType: 'Quarterly Pest Control',
  windowStart: '09:00', status: 'confirmed', customerConfirmed: false,
  rescheduleUrl: '/reschedule/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
};

beforeEach(() => {
  Object.values(api).forEach((fn) => { if (typeof fn?.mockResolvedValue === 'function') fn.mockResolvedValue(null); });
  api.getSchedule.mockResolvedValue({ upcoming: [upcomingVisit] });
  api.getContactNotificationPrefs.mockResolvedValue(contactPrefs());
  api.updateContactNotificationPrefs.mockImplementation(async (patch) => {
    const next = contactPrefs();
    next.preferences = { ...next.preferences, ...patch };
    if (patch.consentAttested) next.consentAttestedAt = '2026-10-20T00:00:00Z';
    return next;
  });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

async function renderSchedule(customer, props = {}) {
  render(<ScheduleTab customer={customer} onRequestVisit={props.onRequestVisit ?? null} />);
  await waitFor(() => expect(api.getSchedule).toHaveBeenCalled());
  await screen.findByText(/Quarterly Pest Control/);
}

describe('ScheduleTab — contact session is view-only', () => {
  it('lists the visit but renders no Confirm, no Reschedule, and never reads the holder\'s preferences', async () => {
    await renderSchedule(contactCustomer);
    expect(screen.getByText(/Quarterly Pest Control/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^confirm/i })).not.toBeInTheDocument();
    expect(screen.queryByText('Reschedule')).not.toBeInTheDocument();
    expect(screen.queryByText('Request Visit')).not.toBeInTheDocument();
    // The holder's "You'll hear from us" timeline is built from the holder's
    // prefs; a contact's own choices live on their card (codex r6).
    expect(screen.queryByText("You'll hear from us")).not.toBeInTheDocument();
    expect(api.getNotificationPrefs).not.toHaveBeenCalled();
    expect(api.getPropertyNotificationPrefs).not.toHaveBeenCalled();
    // The holder's cards are gone; the contact's own card is up.
    expect(screen.queryByText('Reminder Settings')).not.toBeInTheDocument();
    expect(screen.queryByText('On-location contacts')).not.toBeInTheDocument();
    expect(await screen.findByTestId('contact-notification-card')).toBeInTheDocument();
  });

  it('with nothing booked, a contact sees the no-visits panel with the contact copy and no Request action (codex r22)', async () => {
    api.getSchedule.mockResolvedValue({ upcoming: [], hasCancellableWork: false });
    render(<ScheduleTab customer={contactCustomer} onRequestVisit={null} />);
    await waitFor(() => expect(api.getSchedule).toHaveBeenCalled());
    expect(await screen.findByText(/Nothing is on the calendar for this property yet/)).toBeInTheDocument();
    expect(screen.queryByText('Request a Visit')).not.toBeInTheDocument();
  });

  it('a holder session renders the mutations and the holder cards, and no contact card', async () => {
    api.getNotificationPrefs.mockResolvedValue({ appointmentConfirmation: true });
    api.getPropertyNotificationPrefs.mockResolvedValue({ properties: [] });
    await renderSchedule(holderCustomer, { onRequestVisit: vi.fn() });
    expect(screen.getByRole('button', { name: /^confirm/i })).toBeInTheDocument();
    expect(screen.getByText('Reschedule')).toBeInTheDocument();
    expect(screen.getByText("You'll hear from us")).toBeInTheDocument();
    expect(api.getNotificationPrefs).toHaveBeenCalled();
    expect(api.getContactNotificationPrefs).not.toHaveBeenCalled();
    expect(screen.queryByTestId('contact-notification-card')).not.toBeInTheDocument();
  });
});

describe('DocumentSection — contact session', () => {
  const sectionProps = {
    section: { id: 'service_report', label: 'Service Reports', icon: 'document' },
    emptyMessage: 'Nothing here yet',
    onDownload: vi.fn(), onShare: vi.fn(), onShareWithRealtor: vi.fn(), shareStatus: {},
    getExpirationBadge: () => null, formatDate: () => 'Jul 1, 2026', relativeTime: () => null, formatSize: () => null, compact: false,
  };
  const report = { id: 'auto_report_svc-1', title: 'Visit Report — Pest Control', documentType: 'service_report', viewUrl: '/report/tok', isAutoGenerated: true, linkedServiceRecordId: 'svc-1' };

  it('a contact can open a report but never shares it; the holder keeps Share', () => {
    const { unmount } = render(<DocumentSection {...sectionProps} customer={contactCustomer} items={[report]} />);
    expect(screen.getByRole('button', { name: /open visit report/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /share visit report/i })).not.toBeInTheDocument();
    unmount();
    render(<DocumentSection {...sectionProps} customer={holderCustomer} items={[report]} />);
    expect(screen.getByRole('button', { name: /share visit report/i })).toBeInTheDocument();
  });
});

describe('ContactNotificationCard', () => {
  it('shows the contact\'s effective choices; the holder\'s account-wide off is locked', async () => {
    await renderSchedule(contactCustomer);
    await screen.findByTestId('contact-notification-card');
    expect(screen.getByText(/Choose which updates reach you at \+19415550202/)).toBeInTheDocument();
    expect(screen.getByText('Turned off for this property by the account holder')).toBeInTheDocument();
    const reminder72 = screen.getByRole('switch', { name: '3-day reminder' });
    expect(reminder72).toBeDisabled();
    expect(reminder72).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByRole('combobox', { name: 'Delivery method for 3-day reminder' })).toBeDisabled();
  });

  it('turning a purpose OFF saves without the consent statement', async () => {
    await renderSchedule(contactCustomer);
    await screen.findByTestId('contact-notification-card');
    fireEvent.click(screen.getByRole('switch', { name: 'On the way' }));
    await waitFor(() => expect(api.updateContactNotificationPrefs).toHaveBeenCalledWith({ techEnRoute: false }));
    expect(alerts.showCustomerAlert).not.toHaveBeenCalled();
  });

  it('turning texts ON needs the consent statement; ticking it records the attestation at once and the statement disappears', async () => {
    api.getContactNotificationPrefs.mockResolvedValue({ ...contactPrefs(), preferences: { ...contactPrefs().preferences, smsEnabled: false } });
    await renderSchedule(contactCustomer);
    await screen.findByTestId('contact-notification-card');
    fireEvent.click(screen.getByRole('switch', { name: 'Text messages' }));
    expect(api.updateContactNotificationPrefs).not.toHaveBeenCalled();
    expect(alerts.showCustomerAlert).toHaveBeenCalledWith(expect.stringMatching(/consent statement/i));
    // The pending opt-in text is mentioned in the statement.
    expect(screen.getByText(/agreeing here confirms it/i)).toBeInTheDocument();
    // The tick itself is the attestation (codex r2): recorded without waiting
    // for a preference change the already-on defaults may never make.
    fireEvent.click(screen.getByRole('checkbox'));
    await waitFor(() => expect(api.updateContactNotificationPrefs).toHaveBeenCalledWith({ consentAttested: true }));
    await waitFor(() => expect(screen.queryByRole('checkbox')).not.toBeInTheDocument());
    // The card now shows the server's answer (texts on), and a later save
    // carries no second attestation.
    expect(screen.getByRole('switch', { name: 'Text messages' })).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByRole('switch', { name: 'Text messages' }));
    await waitFor(() => expect(api.updateContactNotificationPrefs).toHaveBeenLastCalledWith({ smsEnabled: false }));
  });

  it('re-enabling an email-only purpose, or any purpose while texts are off, needs no consent statement (the effective text path does not open — codex r8)', async () => {
    const state = { ...contactPrefs(), preferences: { ...contactPrefs().preferences, techEnRoute: false, enRouteChannel: 'email', techArrived: false, smsEnabled: false } };
    api.getContactNotificationPrefs.mockResolvedValue(state);
    api.updateContactNotificationPrefs.mockImplementation(async (patch) => ({ ...state, preferences: { ...state.preferences, ...patch } }));
    await renderSchedule(contactCustomer);
    await screen.findByTestId('contact-notification-card');
    fireEvent.click(screen.getByRole('switch', { name: 'On the way' }));
    await waitFor(() => expect(api.updateContactNotificationPrefs).toHaveBeenCalledWith({ techEnRoute: true }));
    await waitFor(() => expect(screen.getByRole('switch', { name: 'On the way' })).toHaveAttribute('aria-checked', 'true'));
    fireEvent.click(screen.getByRole('switch', { name: 'Technician arrival' }));
    await waitFor(() => expect(api.updateContactNotificationPrefs).toHaveBeenLastCalledWith({ techArrived: true }));
    expect(alerts.showCustomerAlert).not.toHaveBeenCalled();
  });

  it('the Service reports row offers Text, Email and both', async () => {
    await renderSchedule(contactCustomer);
    await screen.findByTestId('contact-notification-card');
    const options = (name) => [...screen.getByRole('combobox', { name }).querySelectorAll('option')].map((o) => o.value);
    expect(options('Delivery method for Service reports')).toEqual(['both', 'sms', 'email']);
    expect(options('Delivery method for On the way')).toEqual(['both', 'sms', 'email']);
  });

  it('a failed attestation un-ticks the statement and says so', async () => {
    api.updateContactNotificationPrefs.mockRejectedValueOnce(new Error('offline'));
    await renderSchedule(contactCustomer);
    await screen.findByTestId('contact-notification-card');
    fireEvent.click(screen.getByRole('checkbox'));
    await waitFor(() => expect(alerts.showCustomerAlert).toHaveBeenCalledWith('offline'));
    expect(screen.getByRole('checkbox')).not.toBeChecked();
  });

  it('the Email messages master switch writes emailEnabled, and is absent with no address on file', async () => {
    await renderSchedule(contactCustomer);
    await screen.findByTestId('contact-notification-card');
    fireEvent.click(screen.getByRole('switch', { name: 'Email messages' }));
    await waitFor(() => expect(api.updateContactNotificationPrefs).toHaveBeenCalledWith({ emailEnabled: false }));
    cleanup();
    api.getContactNotificationPrefs.mockResolvedValue({ ...contactPrefs(), emailAvailable: false });
    await renderSchedule(contactCustomer);
    await screen.findByTestId('contact-notification-card');
    expect(screen.queryByRole('switch', { name: 'Email messages' })).not.toBeInTheDocument();
  });

  it('a contact who replied STOP sees the START recovery note, and the statement never reads as texts switched back on (codex r3)', async () => {
    api.getContactNotificationPrefs.mockResolvedValue({ ...contactPrefs(), smsOptin: 'declined' });
    api.updateContactNotificationPrefs.mockImplementation(async (patch) => ({ ...contactPrefs(), smsOptin: 'declined', consentAttestedAt: patch.consentAttested ? '2026-10-20T00:00:00Z' : null }));
    await renderSchedule(contactCustomer);
    await screen.findByTestId('contact-notification-card');
    expect(screen.getByRole('status')).toHaveTextContent(/replied STOP.*text START/);
    expect(screen.getByText(/texts stay paused until you text START/i)).toBeInTheDocument();
    expect(screen.queryByText(/agreeing here confirms it/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox'));
    await waitFor(() => expect(screen.queryByRole('checkbox')).not.toBeInTheDocument());
    // Attested, still paused: the note stays.
    expect(screen.getByRole('status')).toHaveTextContent(/replied STOP/);
  });

  it('a contact the report rule withholds from sees no Service reports row, and a note instead', async () => {
    api.getContactNotificationPrefs.mockResolvedValue({ ...contactPrefs(), reportsWithheld: true, emailAvailable: false });
    await renderSchedule(contactCustomer);
    await screen.findByTestId('contact-notification-card');
    expect(screen.queryByRole('switch', { name: 'Service reports' })).not.toBeInTheDocument();
    expect(screen.getByText('Service reports for this property go to the account holder.')).toBeInTheDocument();
    // No email on file: no Email delivery choice.
    const select = screen.getByRole('combobox', { name: 'Delivery method for On the way' });
    expect([...select.options].map((o) => o.value)).toEqual(['both', 'sms']);
  });

  it('a failed read offers a retry instead of a blank card', async () => {
    api.getContactNotificationPrefs.mockRejectedValueOnce(new Error('nope')).mockResolvedValueOnce(contactPrefs());
    await renderSchedule(contactCustomer);
    const retry = await screen.findByRole('button', { name: 'Try again' });
    fireEvent.click(retry);
    expect(await screen.findByTestId('contact-notification-card')).toBeInTheDocument();
  });

  // A fresh native install has no device token until the OS permission is
  // asked for, and a contact session mounts neither the bell nor the holder's
  // app rows that ask it (codex #6364 r1 P2): the card asks.
  it('in the native app, a contact whose phone has not allowed notifications is offered "Connect this device"; the web and a granted device are not', async () => {
    native.isNativeApp.mockReturnValue(true);
    native.deviceState = 'prompt';
    await renderSchedule(contactCustomer);
    await screen.findByTestId('contact-notification-card');
    fireEvent.click(screen.getByRole('button', { name: 'Connect this device' }));
    expect(native.enable).toHaveBeenCalledTimes(1);
    cleanup();
    native.deviceState = 'granted';
    await renderSchedule(contactCustomer);
    await screen.findByTestId('contact-notification-card');
    expect(screen.queryByTestId('contact-device-enroll')).not.toBeInTheDocument();
    cleanup();
    native.isNativeApp.mockReturnValue(false);
    native.deviceState = 'web';
    await renderSchedule(contactCustomer);
    await screen.findByTestId('contact-notification-card');
    expect(screen.queryByTestId('contact-device-enroll')).not.toBeInTheDocument();
  });
});

describe('ScheduleTab — a contact on several rows', () => {
  it('sees the property picker but no "Next visit at each property" chips (that summary is never read for a contact — codex r1 P2)', async () => {
    const properties = [
      { id: 'cust-1', profileLabel: 'Palm Ave', isPrimaryProfile: true },
      { id: 'cust-2', profileLabel: 'Oak St', isPrimaryProfile: true },
    ];
    render(<ScheduleTab customer={contactCustomer} properties={properties} activePropertyId="cust-1" onSelectProperty={vi.fn()} />);
    await screen.findByText(/Quarterly Pest Control/);
    expect(screen.getByText("You're viewing")).toBeInTheDocument();
    expect(screen.queryByText('Next visit at each property')).not.toBeInTheDocument();
    expect(screen.queryByText('Checking…')).not.toBeInTheDocument();
  });
});

describe('Full-access contact session (GATE_CONTACT_FULL_ACCESS)', () => {
  it('ScheduleTab unlocks Confirm, Reschedule, and Request a Visit while still hiding holder prefs and showing ContactNotificationCard', async () => {
    await renderSchedule(fullAccessContactCustomer, { onRequestVisit: vi.fn() });
    expect(screen.getByRole('button', { name: /^confirm/i })).toBeInTheDocument();
    expect(screen.getByText('Reschedule')).toBeInTheDocument();
    expect(api.getNotificationPrefs).not.toHaveBeenCalled();
    expect(api.getPropertyNotificationPrefs).not.toHaveBeenCalled();
    expect(screen.queryByText('Reminder Settings')).not.toBeInTheDocument();
    expect(screen.queryByText('On-location contacts')).not.toBeInTheDocument();
    expect(await screen.findByTestId('contact-notification-card')).toBeInTheDocument();
  });

  it('Holder contacts editor defaults newly added contacts to Full access, keeps existing view-only contacts unchanged, disables tenant slots, and requires both checkboxes', async () => {
    api.getNotificationPrefs.mockResolvedValue({ appointmentConfirmation: true });
    api.getReminderContacts.mockResolvedValue({
      reminderContacts: [{ id: 'rc-1', firstName: 'Jordan', lastName: 'Caller', phone: '+19415550333', stopped: false, inContacts: false, canGiveAppAccess: true }],
    });
    api.getPropertyNotificationPrefs.mockResolvedValue({
      contactFullAccessAvailable: true,
      fullAccessDisclosureVersion: 'contact_full_access_v1',
      properties: [{
        id: 'cust-1',
        profileLabel: 'Primary',
        address: { line1: '100 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34205' },
        preferences: {},
        serviceContacts: [
          { firstName: 'Casey', lastName: 'Tenant', phone: '+19415550111', email: '', accessLevel: 'view_only', eligibleForFullAccess: false },
        ],
      }],
    });
    api.updatePropertyNotificationPrefs.mockImplementation(async (_id, body) => ({
      success: true,
      preferences: {},
      serviceContacts: body.serviceContacts.map((c) => ({ ...c, eligibleForFullAccess: c.phone !== '+19415550111' })),
    }));

    await renderSchedule(holderCustomer, { onRequestVisit: vi.fn() });
    const fullRadiosInitial = await screen.findAllByRole('radio', { name: /Full access/i });
    expect(fullRadiosInitial[0]).toBeDisabled();
    expect(screen.getByText(/Tenants and managed-property contacts can receive visit alerts only/)).toBeInTheDocument();
    expect(screen.queryByTestId('contact-full-access-consent')).not.toBeInTheDocument();

    // Add a new contact — defaults to Full access.
    fireEvent.click(screen.getByRole('button', { name: /\+ Add another contact/i }));
    const firstInputs = screen.getAllByLabelText('First name');
    const phoneInputs = screen.getAllByLabelText('Phone number');
    fireEvent.change(firstInputs[1], { target: { value: 'Taylor' } });
    fireEvent.change(phoneInputs[1], { target: { value: '9415550199' } });

    const fullRadiosAfterAdd = screen.getAllByRole('radio', { name: /Full access/i });
    expect(fullRadiosAfterAdd[1]).toHaveAttribute('aria-checked', 'true');
    const fullConsentBox = await screen.findByTestId('contact-full-access-consent');
    expect(fullConsentBox).toBeInTheDocument();

    // Ticking only TCPA blocks save until billing authorization is checked too.
    fireEvent.click(document.getElementById('svc-contact-consent-cust-1'));
    fireEvent.click(screen.getByRole('button', { name: /Save contacts/i }));
    expect(alerts.showCustomerAlert).toHaveBeenCalledWith(expect.stringMatching(/full-access billing authorization/i));
    expect(api.updatePropertyNotificationPrefs).not.toHaveBeenCalled();

    // Ticking both checkboxes submits the full-access payload cleanly.
    fireEvent.click(document.getElementById('svc-contact-full-access-consent-cust-1'));
    fireEvent.click(screen.getByRole('button', { name: /Save contacts/i }));
    await waitFor(() => expect(api.updatePropertyNotificationPrefs).toHaveBeenCalledWith('cust-1', expect.objectContaining({
      serviceContactsConsent: true,
      serviceContactsFullAccessConsent: true,
      fullAccessDisclosureVersion: 'contact_full_access_v1',
      serviceContacts: expect.arrayContaining([
        expect.objectContaining({ phone: '+19415550111', accessLevel: 'view_only' }),
        expect.objectContaining({ firstName: 'Taylor', phone: '9415550199', accessLevel: 'full_access' }),
      ]),
    })));

    // "Give app access" from call-named list copies as view_only, never full_access.
    const giveAccessBtn = await screen.findByRole('button', { name: /Give app access/i });
    fireEvent.click(giveAccessBtn);
    const fullRadiosAfterCopy = screen.getAllByRole('radio', { name: /Full access/i });
    expect(fullRadiosAfterCopy[2]).toHaveAttribute('aria-checked', 'false');
    expect(screen.queryByTestId('contact-full-access-consent')).not.toBeInTheDocument();
  });

  it('BillingTab hides holder billing prefs, ignores stripped null payUrl links, and enforces payerWalletLocked', async () => {
    api.getPayments.mockResolvedValue({ payments: [], hasMore: false });
    api.getBalance.mockResolvedValue({
      currentBalance: 89,
      openInvoices: [{ id: 'inv-1', amountDue: 89, payUrl: null }],
      credits: [{ id: 'cr-1', amount: 25, type: 'service' }],
      totalCredits: 25,
    });
    api.getCards.mockResolvedValue({ cards: [], payerWalletLocked: true });
    api.getAutopay.mockResolvedValue({ state: 'locked', payerWalletLocked: true, autopay_enabled: false, payment_methods: [] });

    render(<BillingTab customer={{ ...fullAccessContactCustomer, payerWalletLocked: true }} />);
    expect(await screen.findByTestId('payer-wallet-locked-banner')).toBeInTheDocument();
    expect(api.getNotificationPrefs).not.toHaveBeenCalled();
    expect(api.getCards).not.toHaveBeenCalled();
    expect(screen.queryByText('Billing notifications')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Add payment/i })).not.toBeInTheDocument();
    expect(screen.queryByTestId('auto-apply-credit-row')).not.toBeInTheDocument();
    expect(screen.queryByText(/Pay \$89 now/i)).not.toBeInTheDocument();
    expect(screen.getAllByText('Managed by payer').length).toBeGreaterThanOrEqual(1);
  });

  it('MyPlanTab hides Cancel plan, Moving and termite annual plan decline button for contacts', async () => {
    api.getNextService.mockResolvedValue({ next: upcomingVisit });
    api.getSchedule.mockResolvedValue({ upcoming: [upcomingVisit], hasCancellableWork: true });
    api.getServices.mockResolvedValue({ services: [] });
    api.getAutopay.mockResolvedValue({ state: 'active', billing_mode: 'monthly' });
    api.getTermiteAnnualPlan.mockResolvedValue({
      available: true,
      terms: [{ id: 'term-1', termEnd: '2027-06-01', prepayAmount: 299, declined: false, canDecline: true }],
    });
    api.getStationMap.mockResolvedValue({ available: false });
    api.oneTapOffers.mockResolvedValue({ offers: [] });
    api.getPestFrequency.mockResolvedValue({ available: false });

    render(<MyPlanTab customer={fullAccessContactCustomer} onOpenRequest={vi.fn()} />);
    expect(await screen.findByText('Termite annual plan')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel plan' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Don’t renew my plan/i })).not.toBeInTheDocument();
    expect(api.getMovingStatus).not.toHaveBeenCalled();
  });

  it('ReferTab shows referral code/copy but hides holder-only SMS and Email invite forms for contacts', async () => {
    api.getReferrals.mockResolvedValue({
      enrolled: true,
      referralCode: 'WAVES123',
      referralLink: 'https://portal.wavespestcontrol.com/r/WAVES123',
      stats: { totalReferrals: 1, converted: 0, pending: 1, totalClicks: 2 },
      referrals: [],
    });

    render(<ReferTab customer={fullAccessContactCustomer} />);
    expect(await screen.findByText('WAVES123')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy' })).toBeInTheDocument();
    expect(screen.queryByText('Send SMS Invite')).not.toBeInTheDocument();
    expect(screen.queryByText('Send Email Invite')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Email' })).not.toBeInTheDocument();
  });
});
