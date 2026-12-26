// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockFireGlassConfetti = vi.fn();
vi.mock('../../glass/glass-engine', () => ({
  fireGlassConfetti: (...args) => mockFireGlassConfetti(...args),
}));

import PromoCodeSection from './PromoCodeSection';

beforeEach(() => {
  mockFireGlassConfetti.mockClear();
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
    cb(0);
    return 1;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
});

const open = { canEnter: true, applied: null };
const applied = (credited = false) => ({ canEnter: false, applied: { code: 'SAVE25', creditAmount: 25, credited } });

// The section starts as a link; the field opens on tap.
const openField = () => fireEvent.click(screen.getByRole('button', { name: /^Add a / }));

const typeAndApply = (value) => {
  fireEvent.change(screen.getByLabelText('Promo code'), { target: { value } });
  fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
};

describe('PromoCodeSection', () => {
  it('renders nothing without a served block, or when the block offers neither a field nor a code', () => {
    const { container, rerender } = render(<PromoCodeSection promoCode={null} submitCode={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<PromoCodeSection promoCode={{ canEnter: false, applied: null }} submitCode={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('an accepted code replaces the field with the server amount, fires confetti once, blurs input, and shows the next-step button', async () => {
    const submitCode = vi.fn(async () => ({ ok: true, promoCode: applied() }));
    const onNext = vi.fn();
    render(
      <PromoCodeSection
        promoCode={open}
        submitCode={submitCode}
        nextStep={{ label: 'Pick your first visit', onClick: onNext }}
      />,
    );
    openField();
    const input = screen.getByLabelText('Promo code');
    input.focus();
    expect(document.activeElement).toBe(input);

    typeAndApply('  save25 ');
    await waitFor(() => expect(screen.getByText('Promo code SAVE25')).toBeInTheDocument());
    expect(submitCode).toHaveBeenCalledWith('save25');
    expect(screen.getByText(/add a \$25(\.00)? credit to your account when you accept this estimate/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Apply' })).not.toBeInTheDocument();
    expect(document.activeElement).not.toBe(input);
    expect(mockFireGlassConfetti).toHaveBeenCalledTimes(1);

    const nextBtn = screen.getByRole('button', { name: 'Pick your first visit' });
    fireEvent.click(nextBtn);
    expect(onNext).toHaveBeenCalledTimes(1);
  });

  it('after acceptance (or on reload with an already-applied code) confetti does not fire and no next-step button shows without nextStep', () => {
    render(<PromoCodeSection promoCode={applied(true)} submitCode={vi.fn()} />);
    expect(screen.getByText(/\$25(\.00)? credit was added to your account/)).toBeInTheDocument();
    expect(mockFireGlassConfetti).not.toHaveBeenCalled();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('confetti errors never break the applied confirmation card', async () => {
    mockFireGlassConfetti.mockImplementation(() => { throw new Error('animation unsupported'); });
    const submitCode = vi.fn(async () => ({ ok: true, promoCode: applied() }));
    render(<PromoCodeSection promoCode={open} submitCode={submitCode} />);
    openField();
    typeAndApply('SAVE25');
    await waitFor(() => expect(screen.getByText('Promo code SAVE25')).toBeInTheDocument());
    expect(mockFireGlassConfetti).toHaveBeenCalledTimes(1);
  });

  it('a refused code keeps the field and says so without confetti; a failed request asks for a retry', async () => {
    const submitCode = vi.fn()
      .mockResolvedValueOnce({ ok: false, error: 'invalid_code' })
      .mockRejectedValueOnce(new Error('offline'));
    render(<PromoCodeSection promoCode={open} submitCode={submitCode} />);
    openField();
    typeAndApply('NOPE');
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('That code isn’t valid for this estimate.'));
    expect(mockFireGlassConfetti).not.toHaveBeenCalled();
    typeAndApply('NOPE2');
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Please try again.'));
    expect(mockFireGlassConfetti).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Promo code')).toBeInTheDocument();
  });

  it('names the kinds of code the server takes, and shows a saved referral code with the server note', async () => {
    const referral = { canEnter: false, applied: { code: 'WAVES-JANE', referral: true, note: 'You’ll get a $25.00 account credit after your first recurring service.' } };
    const submitCode = vi.fn(async () => ({ ok: true, promoCode: referral }));
    const { unmount } = render(<PromoCodeSection promoCode={{ ...open, acceptsReferral: true, acceptsPromo: false }} submitCode={submitCode} />);
    expect(screen.getByRole('button', { name: 'Add a referral code' })).toBeInTheDocument();
    unmount();

    render(<PromoCodeSection promoCode={{ ...open, acceptsReferral: true }} submitCode={submitCode} />);
    fireEvent.click(screen.getByRole('button', { name: 'Add a promo or referral code' }));
    fireEvent.change(screen.getByLabelText('Promo or referral code'), { target: { value: 'waves-jane' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(screen.getByText('Referral code WAVES-JANE')).toBeInTheDocument());
    expect(screen.getByText('You’ll get a $25.00 account credit after your first recurring service.')).toBeInTheDocument();
    expect(mockFireGlassConfetti).toHaveBeenCalledTimes(1);
  });

  it('a staff preview never submits and hides the next-step button even when already applied', () => {
    const submitCode = vi.fn();
    const { rerender } = render(
      <PromoCodeSection
        promoCode={open}
        submitCode={submitCode}
        staffView
        nextStep={{ label: 'Pick your first visit', onClick: vi.fn() }}
      />,
    );
    openField();
    expect(screen.getByLabelText('Promo code')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled();
    fireEvent.submit(screen.getByLabelText('Promo code').closest('form'));
    expect(submitCode).not.toHaveBeenCalled();

    rerender(
      <PromoCodeSection
        promoCode={applied(false)}
        submitCode={submitCode}
        staffView
        nextStep={{ label: 'Pick your first visit', onClick: vi.fn() }}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Pick your first visit' })).not.toBeInTheDocument();
  });
});
