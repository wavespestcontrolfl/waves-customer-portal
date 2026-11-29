// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PaymentPreferenceButtons from './PaymentPreferenceButtons';

afterEach(() => cleanup());

describe('PaymentPreferenceButtons firstVisitDiscount preview', () => {
  const quarterly = { billingFrequencyKey: 'quarterly', monthly: 45, perVisit: 135, annual: 540 };
  const setupFee = { amount: 99, service: 'waveguard_setup', waivedWithPrepay: true };

  it('shows negative first-visit discount line, reduced Invoice total, and Year-1 prepay row on recurring quotes', () => {
    render(
      <PaymentPreferenceButtons
        onSelect={vi.fn()}
        disabled={false}
        serviceMode="recurring"
        setupFee={setupFee}
        annualPrepayEligible
        selectedFrequency={quarterly}
        firstVisitDiscount={{ amount: 50, label: '$50 off first visit' }}
      />,
    );

    expect(screen.getByText('$50 off first visit')).toBeInTheDocument();
    expect(screen.getByText('$50 off first visit (Year 1)')).toBeInTheDocument();
    expect(screen.getAllByText('−$50.00')).toHaveLength(2);
    // $99 setup + $135 first app - $50 discount = $184.00
    expect(screen.getByText('$184.00')).toBeInTheDocument();
    expect(screen.getByText(/Applies to your first bill only; ongoing visits are at the regular rate/i)).toBeInTheDocument();
    expect(screen.getByText(/Applies to Year 1 only; renewal is at the regular rate/i)).toBeInTheDocument();
  });

  it('caps first-visit discount at the invoice subtotal and still renders $0.00 total', () => {
    render(
      <PaymentPreferenceButtons
        onSelect={vi.fn()}
        disabled={false}
        serviceMode="recurring"
        setupFee={{ amount: 99, service: 'waveguard_setup' }}
        selectedFrequency={{ billingFrequencyKey: 'monthly', monthly: 45 }}
        firstVisitDiscount={{ amount: 150, label: 'Intro credit' }}
      />,
    );

    expect(screen.getByText('Intro credit')).toBeInTheDocument();
    expect(screen.getByText('−$99.00')).toBeInTheDocument();
    expect(screen.getByText('Invoice total')).toBeInTheDocument();
    expect(screen.getByText('$0.00')).toBeInTheDocument();
  });

  it('surfaces first-visit discount note in invoice mode', () => {
    render(
      <PaymentPreferenceButtons
        onSelect={vi.fn()}
        disabled={false}
        serviceMode="recurring"
        invoiceMode
        firstVisitDiscount={{ amount: 50, label: '$50 off setup' }}
      />,
    );

    expect(screen.getByText(/\$50 off setup/)).toBeInTheDocument();
    expect(screen.getByText(/on your first invoice only/i)).toBeInTheDocument();
  });

  it('ignores firstVisitDiscount in one-time service mode', () => {
    render(
      <PaymentPreferenceButtons
        onSelect={vi.fn()}
        disabled={false}
        serviceMode="one_time"
        firstVisitDiscount={{ amount: 50, label: '$50 off first visit' }}
      />,
    );

    expect(screen.queryByText(/\$50 off first visit/)).toBeNull();
  });
});
