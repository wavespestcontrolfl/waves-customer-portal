import { useState } from 'react';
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
