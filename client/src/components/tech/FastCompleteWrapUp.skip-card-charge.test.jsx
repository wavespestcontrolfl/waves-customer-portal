// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, fireEvent } from '@testing-library/react';
import FastCompleteWrapUp, { SkipCardChargeBlock, useWrapUp } from './FastCompleteWrapUp';
import { ACTIVE_CARD_HOLD_NOTICE, isChargeableSkipOutcome, wrapUpFields } from '../../lib/fast-complete-wrap-up';
import { getAdminUser } from '../../lib/adminAuth';

afterEach(cleanup);

vi.mock('../../lib/adminAuth', () => ({
  getAdminUser: vi.fn(() => ({ role: 'technician' })),
}));
vi.mock('../../hooks/useWrapUpReads', () => ({
  useNextVisit: () => null,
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

describe('Closeout "Don\'t charge saved card" 3-way choice', () => {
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

  it('shows Check and Zelle later (hiding Cash) for technicians, and derives includePayLink from the selected tender', () => {
    render(
      <Harness
        isAdmin={false}
        service={{ id: 's3', estimatedPrice: 117, createInvoiceOnComplete: true, billingLane: { activeCardHold: false, canSkipCardCharge: true, prediction: { kind: 'auto_charge', amount: 117 } } }}
      />,
    );
    const toggle = screen.getByLabelText(/Don't charge saved card/i);
    fireEvent.click(toggle);

    // Default choice when toggled ON is Check -> includePayLink forced false, Cash hidden for tech
    expect(screen.getByRole('button', { name: 'Check' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Zelle later' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Cash' })).toBeNull();
    expect(screen.queryByLabelText(/Include payment link/i)).toBeNull();
    expect(JSON.parse(screen.getByTestId('posted').textContent)).toMatchObject({
      skipCardCharge: 'check',
      includePayLink: false,
    });

    // Switch to Zelle later -> includePayLink forced true
    fireEvent.click(screen.getByRole('button', { name: 'Zelle later' }));
    expect(JSON.parse(screen.getByTestId('posted').textContent)).toMatchObject({
      skipCardCharge: 'zelle',
      includePayLink: true,
    });
  });

  it('shows Cash option for admins and omits skipCardCharge from wrapUpFields if role lacks permission', () => {
    const onChange = vi.fn();
    render(<SkipCardChargeBlock value="cash" isAdmin onChange={onChange} />);
    expect(screen.getByRole('button', { name: 'Cash' })).toBeTruthy();

    const techBody = wrapUpFields({
      sendSms: true, includePayLink: true, willInvoice: true, willReview: true,
      canSkipCardCharge: true, skipCardCharge: 'cash', isAdmin: false,
    });
    expect(techBody.skipCardCharge).toBeUndefined();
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
