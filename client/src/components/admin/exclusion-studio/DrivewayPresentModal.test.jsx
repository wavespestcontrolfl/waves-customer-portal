// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import DrivewayPresentModal from './DrivewayPresentModal';

afterEach(cleanup);

describe('DrivewayPresentModal', () => {
  it('renders clean customer estimate iframe and requires two-step confirmation to return to staff view', () => {
    const onClose = vi.fn();
    const { getByTestId, getByText, queryByText } = render(
      <DrivewayPresentModal open estimateToken="tok_abc123" address="4120 Palm Breeze Ln" onClose={onClose} />,
    );
    const modal = getByTestId('driveway-present-modal');
    expect(modal.querySelector('iframe')).toHaveAttribute('src', '/estimate/tok_abc123');
    expect(queryByText(/Route-Profit/i)).toBeNull();

    // First tap switches to confirmation state without closing immediately
    fireEvent.click(getByText('Staff Exit'));
    expect(onClose).not.toHaveBeenCalled();

    // Second tap exits back to staff mode
    fireEvent.click(getByText('Confirm Staff Return'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
