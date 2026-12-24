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
