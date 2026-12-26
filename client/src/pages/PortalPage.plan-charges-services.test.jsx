// @vitest-environment jsdom
// The Learn sentence "Your {tier} plan includes ..." names the member's OWN
// plan services (owner 2026-11-22, "fix box"); it once listed the first N
// catalog services for an N-service tier, so a lawn-only Bronze member read
// "Pest Control". The server builds the list (planFamilies on the
// all-properties schedule read; server/tests/schedule-plan-families.test.js).
// Billing listed the same services until 2026-12-26; they are on My Plan.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../utils/api', () => ({
  default: {
    getPropertyRecommendations: vi.fn(async () => ({ available: false })),
    requestPropertyRecommendation: vi.fn(),
    saveStripeCard: vi.fn(),
    oneTapGet: vi.fn(),
    oneTapRelease: vi.fn(),
    oneTapConfirm: vi.fn(),
    getSchedule: vi.fn(),
    getNextService: vi.fn(),
    getNotificationPrefs: vi.fn(),
    getPayments: vi.fn(),
    getBalance: vi.fn(),
    getCards: vi.fn(),
    getAutopay: vi.fn(),
    getAlerts: vi.fn(),
    getBlogPosts: vi.fn(),
    getNewsletterPosts: vi.fn(),
    getExpertPosts: vi.fn(),
    getLocalNews: vi.fn(),
    getFaq: vi.fn(),
    getMonthlyTip: vi.fn(),
    getLawnHealth: vi.fn(),
    getWeather: vi.fn(),
  },
}));
vi.mock('../components/brand/CustomerDialogHost', () => ({
  showCustomerAlert: vi.fn(),
  showCustomerConfirm: vi.fn(async () => true),
}));

import api from '../utils/api';
import { BillingTab, LearnTab } from './PortalPage';

const bronze = { id: 'cust-1', firstName: 'Pat', tier: 'Bronze', monthlyRate: 62, property: {} };
// The all-properties schedule answer. `upcoming` is what My Plan reads; the
// two places under test read planFamilies only. The visit here is a pest
// visit on purpose: a client that classified rows itself would print it.
const schedule = (planFamilies) => ({
  coverageOnly: true,
  upcoming: [{ id: 'v-1', serviceType: 'Quarterly Pest Control', date: '2026-12-10', status: 'pending', isRecurring: true, waveguardQualifying: true, serviceFamily: 'pest_control' }],
  ...(planFamilies === undefined ? {} : { planFamilies }),
});

beforeEach(() => {
  Object.values(api).forEach((fn) => { if (typeof fn?.mockResolvedValue === 'function') fn.mockResolvedValue(null); });
  api.getPropertyRecommendations.mockResolvedValue({ available: false });
  api.getPayments.mockResolvedValue({ payments: [], nextCursor: null });
  api.getBalance.mockResolvedValue({ currentBalance: 0, openInvoices: [] });
  api.getCards.mockResolvedValue({ cards: [] });
  api.getAutopay.mockResolvedValue({ state: 'disabled', autopay_enabled: false, autopay_selected_method_ids: [] });
  api.getSchedule.mockResolvedValue(schedule(['lawn_care']));
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it('Billing names no plan services and does not read the schedule for them', async () => {
  render(<BillingTab customer={bronze} refreshCustomer={vi.fn()} />);
  await screen.findByRole('heading', { name: 'Payments' });
  expect(screen.queryByText(/Lawn Care|Pest Control/)).not.toBeInTheDocument();
  expect(api.getSchedule).not.toHaveBeenCalled();
});

// The sentence sits in the monthly tip card.
describe('LearnTab: "Your plan includes ..."', () => {
  const TIP = { month: 'December', title: 'Check door sweeps', tip: 'Seal gaps before the cold nights.' };
  beforeEach(() => { api.getMonthlyTip.mockResolvedValue(TIP); });

  it('names a lawn-only Bronze member\'s lawn care and never pest control', async () => {
    render(<LearnTab customer={bronze} />);
    expect(await screen.findByText('Your Bronze plan includes Lawn Care.')).toBeInTheDocument();
    expect(screen.queryByText(/plan includes.*Pest Control/)).not.toBeInTheDocument();
    expect(api.getSchedule).toHaveBeenCalledWith(365, { allProperties: true });
  });

  it('names two services for a Silver member, in catalog order', async () => {
    api.getSchedule.mockResolvedValue(schedule(['lawn_care', 'pest_control']));
    render(<LearnTab customer={{ ...bronze, tier: 'Silver' }} />);
    expect(await screen.findByText('Your Silver plan includes Pest Control, Lawn Care.')).toBeInTheDocument();
    expect(screen.getByText(/2 included services in your guidance/)).toBeInTheDocument();
  });

  // The count line counts the names beside it, never the tier's size.
  it('a Platinum member with five services: five names and "5 included services"', async () => {
    api.getSchedule.mockResolvedValue(schedule(['pest_control', 'lawn_care', 'mosquito', 'tree_shrub', 'termite_bait']));
    render(<LearnTab customer={{ ...bronze, tier: 'Platinum' }} />);
    expect(await screen.findByText(/plan includes Pest Control, Lawn Care, Mosquito Control, Tree & Shrub, Termite Bait Monitoring\./)).toBeInTheDocument();
    expect(screen.getByText(/5 included services in your guidance/)).toBeInTheDocument();
  });

  it('a Platinum member with two services on the schedule: two names and "2 included services"', async () => {
    api.getSchedule.mockResolvedValue(schedule(['pest_control', 'lawn_care']));
    render(<LearnTab customer={{ ...bronze, tier: 'Platinum' }} />);
    expect(await screen.findByText('Your Platinum plan includes Pest Control, Lawn Care.')).toBeInTheDocument();
    expect(screen.getByText(/2 included services in your guidance/)).toBeInTheDocument();
    expect(screen.queryByText(/4 included services/)).not.toBeInTheDocument();
  });

  it('a Bronze member the schedule shows two services for: two names and "2 included services"', async () => {
    api.getSchedule.mockResolvedValue(schedule(['pest_control', 'lawn_care']));
    render(<LearnTab customer={bronze} />);
    expect(await screen.findByText('Your Bronze plan includes Pest Control, Lawn Care.')).toBeInTheDocument();
    expect(screen.getByText(/2 included services in your guidance/)).toBeInTheDocument();
  });

  it.each([
    ['an empty list', () => api.getSchedule.mockResolvedValue(schedule([]))],
    ['a failed read', () => api.getSchedule.mockRejectedValue(new Error('offline'))],
  ])('%s: no sentence and no count, never a tier guess; the plan name and the tip stay', async (_label, arrange) => {
    arrange();
    render(<LearnTab customer={bronze} />);
    expect(await screen.findByText(TIP.tip)).toBeInTheDocument();
    await waitFor(() => expect(api.getSchedule).toHaveBeenCalled());
    expect(screen.queryByText(/plan includes/)).not.toBeInTheDocument();
    expect(screen.queryByText(/included service/)).not.toBeInTheDocument();
    expect(screen.getByText('WaveGuard Bronze')).toBeInTheDocument();
  });

  it.each([
    ['a customer with no plan', { ...bronze, tier: null, monthlyRate: 0 }],
    ['a cancelled account', { ...bronze, cancelled: true }],
  ])('%s: no sentence, no count and no schedule read', async (_label, customer) => {
    render(<LearnTab customer={customer} />);
    expect(await screen.findByText(TIP.tip)).toBeInTheDocument();
    expect(api.getSchedule).not.toHaveBeenCalled();
    expect(screen.queryByText(/plan includes/)).not.toBeInTheDocument();
    expect(screen.queryByText(/included service/)).not.toBeInTheDocument();
  });

  it('a customer with no plan keeps the "after activation" line', async () => {
    render(<LearnTab customer={{ ...bronze, tier: null, monthlyRate: 0 }} />);
    expect(await screen.findByText('Plan-specific guidance appears after activation.')).toBeInTheDocument();
  });
});
