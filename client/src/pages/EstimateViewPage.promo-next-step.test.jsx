// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { promoCodeNextStep } from './EstimateViewPage';

describe('promoCodeNextStep', () => {
  const onBooking = vi.fn();
  const onPayment = vi.fn();

  it('returns null in staff preview, while submitting, or when no action section is mounted', () => {
    expect(promoCodeNextStep({ readOnlyPreview: true, canShowSlotPicker: true, onBooking, onPayment })).toBeNull();
    expect(promoCodeNextStep({ submitting: true, canShowSlotPicker: true, onBooking, onPayment })).toBeNull();
    expect(promoCodeNextStep({ canShowSlotPicker: false, hasPaymentSection: false, onBooking, onPayment })).toBeNull();
  });

  it('prioritizes consumer notice signing before slot picking or approval', () => {
    const step = promoCodeNextStep({
      consumerNoticeBlocked: true,
      canShowSlotPicker: true,
      selectedSlotId: 'slot-1',
      hasPaymentSection: true,
      onBooking,
      onPayment,
    });
    expect(step).toEqual({ label: 'Sign notice to continue', onClick: onBooking });
  });

  it('points to slot picking when slots are open and none is selected yet', () => {
    const step = promoCodeNextStep({
      canShowSlotPicker: true,
      selectedSlotId: null,
      hasPaymentSection: false,
      onBooking,
      onPayment,
    });
    expect(step).toEqual({ label: 'Pick your first visit', onClick: onBooking });
  });

  it('points to approval once a slot is selected or when payment mounts directly', () => {
    expect(promoCodeNextStep({
      canShowSlotPicker: true,
      selectedSlotId: 'slot-1',
      hasPaymentSection: true,
      onBooking,
      onPayment,
    })).toEqual({ label: 'Continue to approve', onClick: onPayment });

    expect(promoCodeNextStep({
      canShowSlotPicker: false,
      hasPaymentSection: true,
      onBooking,
      onPayment,
    })).toEqual({ label: 'Continue to approve', onClick: onPayment });
  });
});
