// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import BillingLaneCard from './BillingLaneCard';

afterEach(cleanup);

describe('BillingLaneCard technician balance visibility', () => {
  it('keeps open balance visible when adminActions is false while hiding monthly rate and dues status', () => {
    render(
      <BillingLaneCard
        adminActions={false}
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
    expect(screen.queryByText(/\$49\.00\/mo dues/)).not.toBeInTheDocument();
    expect(screen.queryByText(/This month's dues/)).not.toBeInTheDocument();
  });
});
