// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, fireEvent } from '@testing-library/react';
import FastCompleteWrapUp, { useWrapUp } from './FastCompleteWrapUp';
import { ACTIVE_CARD_HOLD_NOTICE, isChargeableSkipOutcome } from '../../lib/fast-complete-wrap-up';
import { getAdminUser } from '../../lib/adminAuth';

afterEach(cleanup);

vi.mock('../../lib/adminAuth', () => ({
  getAdminUser: vi.fn(() => ({ role: 'technician' })),
}));
vi.mock('../../hooks/useWrapUpReads', () => ({
  useReentrySteppers: () => ({ ext: null, int: null, seeds: null, stepExt: () => {}, stepInt: () => {} }),
  useReviewPreview: () => ({
    firstAsk: false,
    alreadyReviewed: null,
    optOutReasons: [],
    preview: null,
    previewStatus: 'idle',
    composerMeta: null,
    previewRef: { current: {} },
    recheck: async () => null,
    retryPreview: () => {},
  }),
}));

function Harness({ service, isAdmin }) {
  getAdminUser.mockReturnValue({ role: isAdmin ? 'admin' : 'technician' });
  const wrapUp = useWrapUp({
    gate: true,
    service,
    request: vi.fn(),
    base: '/api',
    applicationsRecorded: false,
    customerConcern: false,
  });
  return (
    <div>
      <FastCompleteWrapUp wrapUp={wrapUp} hideComposer />
      <pre data-testid="posted">{JSON.stringify(wrapUp.fields({}))}</pre>
    </div>
  );
}

describe('Closeout "Don\'t charge saved card"', () => {
  it('hides the skip switch when server billingLane.canSkipCardCharge is absent (gate off / untouched)', () => {
    render(
      <Harness
        isAdmin
        service={{ id: 's1', estimatedPrice: 117, createInvoiceOnComplete: true, billingLane: { prediction: { kind: 'auto_charge', amount: 117 } } }}
      />,
    );
    expect(screen.queryByText(/Don't charge saved card/i)).toBeNull();
    const posted = JSON.parse(screen.getByTestId('posted').textContent);
    expect(posted.skipCardCharge).toBeUndefined();
    expect(posted.includePayLink).toBe(true);
  });

  it('shows active card-hold notice and hides skip switch when activeCardHold is true', () => {
    render(
      <Harness
        isAdmin
        service={{ id: 's2', estimatedPrice: 117, createInvoiceOnComplete: true, billingLane: { activeCardHold: true, canSkipCardCharge: false, prediction: { kind: 'auto_charge', amount: 117 } } }}
      />,
    );
    expect(screen.getByText(ACTIVE_CARD_HOLD_NOTICE)).toBeTruthy();
    expect(screen.queryByText(/Don't charge saved card/i)).toBeNull();
  });

  it('is one checkbox with only its words, for the office and the technician: ticked, no card is charged and no pay link is texted', () => {
    const service = { id: 's3', estimatedPrice: 117, createInvoiceOnComplete: true, billingLane: { activeCardHold: false, canSkipCardCharge: true, prediction: { kind: 'auto_charge', amount: 117 } } };
    for (const isAdmin of [false, true]) {
      render(<Harness isAdmin={isAdmin} service={service} />);
      const posted = () => JSON.parse(screen.getByTestId('posted').textContent);
      const box = screen.getByRole('checkbox', { name: "Don't charge saved card" });
      expect(posted()).toMatchObject({ includePayLink: true });
      expect(posted()).not.toHaveProperty('skipCardCharge');
      fireEvent.click(box);
      expect(posted()).toMatchObject({ skipCardCharge: 'other', includePayLink: false });
      expect(screen.queryByText(/check, cash|Zelle|AutoPay/)).toBeNull();
      fireEvent.click(box);
      expect(posted()).not.toHaveProperty('skipCardCharge');
      cleanup();
    }
  });

  it('allows saved-card skip on every chargeable performed outcome and hides it on non-chargeable outcomes', () => {
    expect(isChargeableSkipOutcome('completed')).toBe(true);
    expect(isChargeableSkipOutcome('follow_up_needed')).toBe(true);
    expect(isChargeableSkipOutcome('customer_concern')).toBe(true);
    expect(isChargeableSkipOutcome('incomplete')).toBe(false);
    expect(isChargeableSkipOutcome('inspection_only')).toBe(false);
    expect(isChargeableSkipOutcome('customer_declined')).toBe(false);
  });
});
