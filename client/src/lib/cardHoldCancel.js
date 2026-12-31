import { captureDialogSession, showAdminDialog } from '../components/admin/showAdminDialog';
import { getAdminAuthToken } from './adminAuth';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

// Undetermined (willCharge null) verdicts whose confirm-time check may still
// charge the displayed visit's own fee — the admin waiver applies to it.
const WAIVABLE_UNRESOLVED_CODES = new Set(['unresolved', 'capture_in_flight']);

function fmtFee(amount) {
  const n = Number(amount);
  if (!(n > 0)) return 'the late-cancel fee';
  return `the $${Number.isInteger(n) ? n : n.toFixed(2)} late-cancel fee`;
}

function chargeMessage(preview, fee) {
  // Prefer the server's rule sentence (sticky reschedules charge days
  // outside the visit's own window — "inside the late-cancel window" would
  // be wrong; Codex #3800 r4 P2). Older servers without `rule` keep the
  // legacy copy.
  return preview.rule?.willCharge === true && preview.rule.text
    ? preview.rule.text
    : `This one-time visit has a card on hold, and cancelling now is inside the late-cancel window — ${fee} will be charged.`;
}

/**
 * fetchCardHoldCancelPreview — GET the read-only cancel preview for a visit:
 * { held, feeApplies, feeAmount?, unresolved?, rule: { code, willCharge, text } }.
 * Best-effort: resolves null when the preview can't be fetched.
 */
export async function fetchCardHoldCancelPreview(serviceId) {
  try {
    const r = await fetch(`${API_BASE}/admin/dispatch/${serviceId}/card-hold`, {
      headers: { Authorization: `Bearer ${getAdminAuthToken()}` },
    });
    if (r.ok) return await r.json();
  } catch (_) { /* best-effort — never block a cancel on the preview */ }
  return null;
}

/**
 * confirmCardHoldFeeChoice — shared pre-cancel step for the admin cancel
 * flows (dispatch delete, mobile appointment sheet, schedule sidebar).
 *
 * Fetches the card-hold cancel preview for the visit and, ONLY when
 * cancelling right now would charge the late-cancel fee, walks the operator
 * through the fee decision:
 *
 *   1. "This cancel charges $X — continue?"  Cancel → abort the whole cancel.
 *   2. The person cancelling explicitly chooses waive or charge. Dismissal stops the cancellation.
 *
 * Whoever may cancel decides on the fee: the office, and a technician on their
 * own route (owner 2026-12-26).
 *
 * An unavailable preview uses the undetermined confirmation and waiver
 * choices, just like an unsuccessful server-side fee lookup.
 *
 * Always fetches fresh at confirm time — the CancelFeeNotice at the foot of
 * the cancel card fetched its own copy when the card opened, but that copy
 * can go stale (card reopened later, visit crossing the window boundary,
 * card removed) and a stale verdict here would skip the warning or waive
 * revenue. The notice is display-only.
 *
 * @returns {Promise<{proceed: boolean, waiveCardHoldFee: boolean}>}
 */
export async function confirmCardHoldFeeChoice(serviceId, { scope = 'this_only', about } = {}) {
  // `about`: which visit, when more than one is asked about in a row.
  const named = (text) => [about, text].filter(Boolean).join('\n\n');
  const current = captureDialogSession();
  const stopped = { proceed: false, waiveCardHoldFee: false };
  const preview = await fetchCardHoldCancelPreview(serviceId) || {
    rule: {
      code: 'unresolved',
      willCharge: null,
      text: "Couldn't check the saved card right now. Cancelling may charge a late-cancel fee. Check billing after cancelling if the fee remains unverified.",
    },
  };
  if (!current()) return stopped;
  // Series cancel (following / all): the server applies ONE waive choice to
  // every target, and siblings are judged on their own saved cards without
  // a preview here. When the displayed visit's own verdict would skip the
  // prompt, the admin still needs a place to waive a sibling's fee — a
  // Waves-initiated series cancel must not bill the customer for lack of a
  // prompt (Codex #3806 r3 P1). Undetermined / chargeable verdicts fall
  // through to their own prompts below, which already carry the waiver.
  const seriesWide = scope !== 'this_only';
  const proceed = async (text) => (await showAdminDialog(named(text), {
    confirmLabel: 'Continue', cancelLabel: 'Keep appointment',
  })) === true && current();
  const chooseFee = async (question) => {
    const scopeNote = seriesWide ? 'This choice applies to all appointments being cancelled. ' : '';
    const choice = await showAdminDialog(
      named(question + '\n\n' + scopeNote + 'Waive the fee if Waves initiated the cancellation. Charge it if the customer cancelled late and the fee applies.'),
      { confirmLabel: 'Waive fee', alternateLabel: 'Apply fee', cancelLabel: 'Go back' },
    );
    if (!current() || (choice !== true && choice !== 'alternate')) return stopped;
    return { proceed: true, waiveCardHoldFee: choice === true };
  };
  const seriesWaiverPrompt = () => chooseFee(
    'The other appointments in this series use their own saved cards. Waive any late-cancel fees?',
  );

  // Undetermined verdict: the in-window "will be charged" prompt would lie,
  // so show the rule's own neutral sentence (Codex #3800 r1 P1). The
  // waiver is still offered when the confirm-time check may still charge —
  // a RETRYABLE lookup failure ('unresolved') or a card capture that can
  // finish with fee consent first ('capture_in_flight') — because both
  // handlers honor waiveCardHoldFee before that check (Codex #3806 r2 P1,
  // r5 P1). A charge already in flight has nothing of ITS OWN left to
  // waive, but a series cancel still judges the siblings on their own
  // cards, so the series-wide waiver stays on offer (r5 P1).
  if (preview?.rule && preview.rule.willCharge === null) {
    if (!await proceed(`${preview.rule.text}\n\nContinue with the cancellation?`)) {
      return stopped;
    }
    if (!WAIVABLE_UNRESOLVED_CODES.has(preview.rule.code)) {
      return seriesWide ? seriesWaiverPrompt() : { proceed: true, waiveCardHoldFee: false };
    }
    return chooseFee('If the fee turns out to apply when you confirm, waive it?');
  }

  if (!preview?.feeApplies) {
    if (seriesWide) return seriesWaiverPrompt();
    return { proceed: true, waiveCardHoldFee: false };
  }

  const fee = fmtFee(preview.feeAmount);
  const chargeCopy = chargeMessage(preview, fee);
  if (!await proceed(`${chargeCopy}\n\nContinue with the cancellation?`)) {
    return stopped;
  }
  return chooseFee(`Waive ${fee}?`);
}
