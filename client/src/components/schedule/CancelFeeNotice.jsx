import { useEffect, useState } from 'react';
import { fetchCardHoldCancelPreview } from '../../lib/cardHoldCancel';

// Foot of the admin cancel card: states whether the customer's saved card
// WILL be charged by this cancel and the exact rule that decides it, in both
// directions ("why it will" / "why it won't"). The sentence comes from the
// server's cancel-fee preview (`rule.text`) so the card, the fee prompt, and
// the charge path all read the same verdict. Owner request 2026-09-03 after
// a $75 warning fired on a visit a week out.
//
// Display-only: the fee-choice prompt at confirm time fetches its own fresh
// preview (a copy taken when the card opened can go stale).

// Series cancels fan out server-side: every target visit is judged on its
// own saved card, and the ONE waive choice from the next prompt is applied
// to all of them — the operator must hear both (Codex #3800 pre-push P1).
const SERIES_CAVEAT = 'The other visits use their own saved cards and may be charged too. If you waive the fee, it is waived for all of them.';

// The verdict as label + sentence.
function useCancelFeeNotice(serviceId, scope) {
  const [state, setState] = useState({ status: 'loading', preview: null });

  useEffect(() => {
    // No visit: drop the last verdict so another visit never flashes stale
    // billing copy (Codex #3806 r3 P2).
    if (!serviceId) { setState({ status: 'loading', preview: null }); return undefined; }
    let cancelled = false;
    setState({ status: 'loading', preview: null });
    fetchCardHoldCancelPreview(serviceId).then((preview) => {
      if (cancelled) return;
      setState({ status: preview ? 'ready' : 'unavailable', preview });
    });
    return () => { cancelled = true; };
  }, [serviceId]);

  const rule = state.preview?.rule;
  let label = 'Saved card';
  let tone = 'neutral';
  let text;
  if (state.status === 'loading') {
    text = 'Checking whether the saved card will be charged…';
  } else if (state.status === 'unavailable' || !rule) {
    // No verdict to relay — and the two rails handle a failed check
    // differently (review park vs free release), so promise neither.
    text = "Couldn't check the saved card right now. The confirmation step re-checks before anything is charged; if it still can't verify, check the visit's billing after cancelling.";
  } else {
    text = rule.text;
    if (rule.willCharge === true) { label = 'Card will be charged'; tone = 'charge'; }
    else if (rule.willCharge === false) { label = 'Card will not be charged'; }
    else { label = 'Charge undetermined'; tone = 'undetermined'; }
  }
  // Series cancels fan out server-side; each sibling's saved card is judged
  // on its own there, so the single-visit verdict must say what it covers
  // (Codex #3800 r1 P1).
  if (scope !== 'this_only') text = `${text} ${SERIES_CAVEAT}`;
  return { code: rule?.code || '', label, tone, text };
}

// `action`: the button this verdict is about, when the window offers two with different ones.
export default function CancelFeeNotice({ serviceId, scope = 'this_only', action = '' }) {
  const { code, label, tone, text } = useCancelFeeNotice(serviceId, scope);
  const labelClass = tone === 'charge' ? 'text-alert-fg' : 'text-ink-primary';
  return (
    <div
      className="rounded-[14px] border border-solid border-[var(--border-default)] px-3 py-2"
      role="status"
      aria-live="polite"
      data-testid="cancel-fee-notice"
      data-rule-code={code}
    >
      <div className={`text-14 font-semibold ${labelClass}`}>{[action, label].filter(Boolean).join(': ')}</div>
      <p className="m-0 mt-1 text-14 leading-6 text-ink-secondary">{text}</p>
    </div>
  );
}
