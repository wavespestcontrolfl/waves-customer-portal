import { useEffect, useRef, useState } from 'react';
import { W } from './tokens';

// What the customer still owes before "Confirm booking" can book, in the order
// the review card asks for it; null when nothing is missing. The button stays
// tappable while something is: greyed out it gave no reason, and customers with
// a held time read it as broken (owner report 2026-12-29).
export function confirmNeeds({ capture = null, phoneMissing, firstNameMissing, lastNameMissing, emailInvalid }) {
  if (capture && !capture.agreed) {
    if (capture.saved) return 'Check the box above to finish.';
    return `Add your ${capture.methodType === 'us_bank_account' ? 'bank account' : 'card'} and check the box above to finish.`;
  }
  if (phoneMissing) return 'Save your mobile number above to finish.';
  if (firstNameMissing) return 'Enter your first name above to finish.';
  if (lastNameMissing) return 'Enter your last name above to finish.';
  if (emailInvalid) return 'Check your email address above, or leave it blank.';
  return null;
}

// The final button's words. `capture` is the inline payment form's state, null
// when that form is not on screen. A method saved before the tap (a wallet, or
// a linked bank) leaves only the booking to confirm.
export function confirmWords({ capture, prepay, prepayAfterVisit }) {
  if (!capture) return null;
  if (prepay) return prepayAfterVisit ? 'Confirm the 12-month plan' : 'Confirm & pay the 12-month plan';
  if (capture.saved) return 'Confirm booking';
  return `Confirm booking & save ${capture.methodType === 'us_bank_account' ? 'bank account' : 'card'}`;
}

// While a method is being saved nothing is booked yet, so the button must not say so.
export function busyWords(capture) {
  if (!capture?.saving) return 'Booking your visit…';
  return `Saving your ${capture.methodType === 'us_bank_account' ? 'bank account' : 'card'}…`;
}

// "Book with Apple Pay" / "Book with Google Pay": the wallet tap also books
// (owner 2026-12-31). `blockers` is whatever must come first: annual prepay
// (its exact total is shown before its own Confirm), a notice to sign, a stale
// quote; a missing name, email or phone in `data` counts too. Only a wallet saves a card before
// Confirm. Decided once, as the save lands: a plan switch or a filled-in gap
// later never books by itself, and after a refusal the customer taps Confirm.
export function useWalletBooking({ capture, data, blockers, onBook }) {
  const books = ![...blockers, ...Object.values(data?.contactGaps || {})].some(Boolean);
  const settled = useRef(false);
  const savedNow = Boolean(capture?.savedNow);
  useEffect(() => {
    // A replaced form reports "not saved" first, which arms the next save.
    if (!savedNow) settled.current = false;
    if (!savedNow || !capture.ready || settled.current) return;
    settled.current = true;
    if (books && capture.agreed && capture.methodType === 'card') onBook();
  }, [savedNow, books, capture, onBook]);
  return books;
}

// The review card's final button. A tap with something missing books nothing and
// says what is left, right above the button.
export default function ConfirmBookingButton({ needs = null, onConfirm, submitting, disabled, style, children }) {
  const [asked, setAsked] = useState(false);
  const locked = submitting || disabled;
  return (
    <>
      {asked && needs ? (
        <div role="alert" style={{ background: '#fff4e5', border: '1px solid #f5bb5c', borderRadius: 12, padding: 12, fontSize: 16, lineHeight: 1.5, color: W.textBody }}>
          <strong>Not booked yet.</strong> {needs}
        </div>
      ) : null}
      <button
        type="button"
        data-website-confirm=""
        onClick={() => { setAsked(!!needs); if (!needs) onConfirm(); }}
        disabled={locked}
        style={locked ? { ...style, opacity: 0.65, cursor: submitting ? 'wait' : 'default' } : style}
      >{children}</button>
    </>
  );
}
