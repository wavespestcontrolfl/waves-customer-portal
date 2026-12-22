// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import DrivewayPresentModal from './DrivewayPresentModal';
import { AdminPortalShellContext } from '../../tech/fieldPortal';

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

  it('sits on the page body, outside the scroll area, and keeps the admin look', () => {
    const { container, getByTestId } = render(
      <AdminPortalShellContext.Provider value="admin-shell-v2">
        <DrivewayPresentModal open estimateToken="tok_abc123" address="4120 Palm Breeze Ln" onClose={() => {}} />
      </AdminPortalShellContext.Provider>,
    );
    const modal = getByTestId('driveway-present-modal');
    expect(modal.parentElement).toBe(document.body);
    expect(container.contains(modal)).toBe(false);
    expect(modal).toHaveClass('admin-shell-v2', 'z-[130]');
  });
});
