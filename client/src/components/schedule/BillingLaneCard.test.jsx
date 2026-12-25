// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import BillingLaneCard from './BillingLaneCard';

afterEach(cleanup);

describe('BillingLaneCard plan money', () => {
  it('shows the open balance, the monthly rate and the dues status', () => {
    render(
      <BillingLaneCard
        billingLane={{
          mode: 'monthly_membership',
          monthlyRate: 49,
          duesPaidThisMonth: true,
          openBalance: 143.75,
          openInvoiceCount: 1,
          hasOverdue: true,
          prediction: { kind: 'covered_membership', amount: null },
        }}
      />,
    );
    expect(screen.getByText(/Open balance: \$143\.75 across 1 unpaid invoice — includes overdue\./i)).toBeInTheDocument();
    expect(document.body).toHaveTextContent('$49.00/mo');
    expect(screen.getByText(/This month's dues: collected/)).toBeInTheDocument();
  });
});

it('a visit linked with others says one invoice for all of them, never its own amount', () => {
  const lane = (kind) => ({ mode: 'per_visit', prediction: { kind, amount: 108 } });
  const { rerender } = render(<BillingLaneCard billingLane={lane('invoice')} linkedJobs={3} />);
  expect(screen.getByText('When all 3 linked jobs are done: one invoice to the customer.')).toBeInTheDocument();
  rerender(<BillingLaneCard billingLane={lane('auto_charge')} linkedJobs={3} />);
  expect(screen.getByText('When all 3 linked jobs are done: one invoice, auto-charged to the saved payment method.')).toBeInTheDocument();
  expect(document.body).not.toHaveTextContent('$108.00');
  rerender(<BillingLaneCard billingLane={lane('invoice')} linkedJobs={0} />);
  expect(screen.getByText('On completion: sends the customer a $108.00 invoice.')).toBeInTheDocument();
  rerender(<BillingLaneCard billingLane={lane('no_charge')} linkedJobs={3} />);
  expect(screen.getByText('On completion: nothing bills for this visit.')).toBeInTheDocument();
});
