// client/src/lib/completion-review-timing.js
//
// The completion options that are pure rules: when the review ask goes out (the
// timing choices, their hints from the server's send-time preview, the custom
// time checks), why it is suppressed, the time-on-site and re-entry fragments.
// Moved out of pages/admin/SchedulePage.jsx unchanged so the full Complete Service
// form and the Fast Complete Wrap-up section (components/tech/FastCompleteWrapUp.jsx)
// follow the same rules. SchedulePage re-exports the ones its tests import.
import { addETDays, etDateString, etDatetimeLocalToISO, etParts, formatETDateOnly, formatETDateTime } from "./timezone";

// Completion panel review timing (owner decisions 2026-09-07). "Automatic"
// is the cadence's smart send window — the server's calculateReviewSendPlan,
// previewed through /admin/reviews/send-time-preview so the panel shows the
// decision dispatch will make. "Customer asked for the link" is recorded on
// the sequence (who/when/source) and goes at the next cadence tick; it is
// never immediate, and the panel says so. The old "Now" / "In 2 hours"
// values are gone: saved drafts carrying them fall back to Automatic.
export const REVIEW_TIMING_OPTIONS = [
  { value: "auto", label: "Automatic (recommended)" },
  { value: "customer_requested", label: "Customer asked for the link" },
  { value: "tomorrow_8", label: "Tomorrow at 8 AM" },
  { value: "custom", label: "Custom time" },
];
export const REVIEW_TIMING_DEFAULT = "auto";
export function normalizeReviewTiming(value) {
  return REVIEW_TIMING_OPTIONS.some((o) => o.value === value) ? value : REVIEW_TIMING_DEFAULT;
}
// What the chosen timing means, from the server preview (never a client
// approximation of the smart window).
export function reviewTimingHint(options) {
  const hint = reviewTimingHintDetails(options);
  if (options.preview?.schedulerEnabled === true && options.reviewTiming !== "customer_requested") {
    return `For a new eligible enrollment: ${hint} An existing cadence keeps its schedule.`;
  }
  return hint;
}
function reviewTimingHintDetails({ reviewTiming, reviewCustomAt, preview, previewStatus, bundled, reportTextExpected }) {
  // The master cron gate is dark: nothing automated sends at all — not the
  // cadence ticks, not the legacy 15-minute scheduler (codex #4140 r15 P1).
  // Only a link bundled into the completion text itself still goes.
  // An UNKNOWN gate state (preview still loading, or failed) is not a
  // promise either: fail closed and say so until the preview succeeds
  // (codex #4140 r18 P1) — the same rule the Reviews page applies.
  if (!(reviewTiming === "customer_requested" && bundled)) {
    if (preview?.schedulerEnabled === false) return "Automated review texts are paused — the scheduler is off (GATE_CRON_JOBS). Nothing will send until it is turned on; the choice is recorded on this visit.";
    if (preview?.schedulerEnabled !== true) {
      if (previewStatus === "loading") return "Loading review timing...";
      return "Could not load review timing right now. Your choice still saves on this visit.";
    }
  }
  return timedReviewHint({ reviewTiming, reviewCustomAt, preview, bundled, reportTextExpected });
}
// With no completion text to follow (texting off, no phone, email only) the
// server passes no anchor and keeps the smart window. Null when the server did
// not name the after-report rule (e.g. legacy mode).
function afterReportHint(preview, reportTextExpected) {
  if (preview?.afterReport !== true) return null;
  const lead = "Review text goes out separately";
  if (reportTextExpected === false) return `${lead} at the smart send window, because no report text goes out to follow.`;
  // The ask is eligible 10 minutes after the report text and goes at the next
  // cadence review send; a target outside the 8 AM–8 PM window waits for the
  // morning. A report held for the morning pulls the ask to 10 minutes after
  // its replay goes out as a text (pullAskAfterHeldReport); the Waves app,
  // opted-out and failed reports keep the smart window, which the panel cannot
  // know ahead of time.
  const tickList = preview.cadenceTickMinutesOfHour || [14, 44];
  // Twelve ticks render as "every 5 minutes".
  const ticks = tickList.length > 2 ? "every 5 minutes" : `${tickList.map((m) => `:${String(m).padStart(2, "0")}`).join(" and ")} each hour`;
  const windowNote = preview.smsSendWindowEnabled ? " A target after 8 PM waits for the next morning." : "";
  const held = " If the report is held for the morning, it goes about 10 minutes after that report text goes out.";
  return `${lead} at the first review send (${ticks}) at least ${afterReportMinutes(preview)} minutes after the report text.${windowNote}${held} If the report goes by the Waves app, or texts are turned off for this customer, it goes at the smart send window.`;
}
export function timedReviewHint({ reviewTiming, reviewCustomAt, preview, bundled, reportTextExpected }) {
  // The server names the rule; the panel words it, never approximating it.
  if (reviewTiming === "auto") return afterReportHint(preview, reportTextExpected) || smartWindowReviewHint(preview);
  if (reviewTiming === "customer_requested") {
    // `bundled` is the panel's own bundling condition (legacy path, completion
    // text going out) — the same shape as dispatch's shouldBundleReview. No
    // bounded time is promised: the next cadence tick still waits for the
    // 8 AM–8 PM send window (codex #4140 r2).
    return bundled
      ? "Review link is included in the completion text."
      : "The request is recorded on this visit. An existing cadence keeps its schedule; otherwise an eligible visit queues a separate review text, subject to the send window.";
  }
  if (reviewTiming === "tomorrow_8") {
    // In cadence mode 8:00 is the eligibility time; the worker's first tick
    // after it is 8:14 (codex #4140 r6).
    // The legacy path likewise: the target becomes a whole-minute delay and
    // the eligibility instant is rebuilt from a later Date.now(), so the row
    // is eligible just after 8:00 and the */15 scheduler sends at 8:15 (r18 P2).
    const tick = windowOpenTickISO(addETDays(new Date(), 1), preview, { after: true });
    return tick ? `Review text goes out separately tomorrow at the first ${tickNoun(preview)} after 8:00 AM — about ${fmtReviewTime(tick)}.` : "Review text goes out separately tomorrow at 8:00 AM.";
  }
  if (reviewTiming === "custom") return customReviewTimingHint(reviewCustomAt, preview);
  return "";
}
// Automatic outside the after-report rule: the smart send window as the server previewed it.
function smartWindowReviewHint(preview) {
  if (!preview?.at) return "Review text goes out separately at the smart send window.";
  // In cadence mode `at` is a jitter-free eligibility time: enrollment
  // adds up to ±15 min (earliestAt..latestAt) and the worker sends on its
  // ticks, so name the ticks either end lands on (codex #4140 r14 P2).
  // The legacy path has no jitter but its own worker ticks (the */15
  // scheduler): the row is eligible just after `at` and texts at the next
  // tick, so name that tick too (codex #4140 r18 P2).
  const lo = preview.reviewSequencesEnabled ? nextCadenceTickISO(preview.earliestAt || preview.at, workerTickMinutes(preview)) : null;
  const hi = nextCadenceTickISO(preview.latestAt || preview.at, workerTickMinutes(preview), { after: true });
  if (lo && hi && lo !== hi) return `Review text goes out separately at the cadence tick after about ${fmtReviewTime(preview.at)} — between about ${fmtReviewTime(lo)} and ${fmtReviewTime(hi)}.`;
  // The legacy +120 lands wherever the completion did — an evening visit's
  // 9:15 PM tick is refused by the send window and the row is re-queued for
  // the next 8 AM (codex #4140 r19 P2). Cadence mode's plan is already
  // fenced inside the window by the server.
  const legacyHeld = !preview.reviewSequencesEnabled && preview.smsSendWindowEnabled === true ? heldToWindowOpenISO(hi || preview.at, preview) : null;
  if (legacyHeld) return `Review text is held for the 8 AM–8 PM window — it goes out at the next 8 AM after about ${fmtReviewTime(preview.at)}, about ${fmtReviewTime(legacyHeld)}.`;
  return `Review text goes out separately, about ${fmtReviewTime(hi || preview.at)}.`;
}
const afterReportMinutes = (preview) => (Number(preview?.afterReportMinutes) > 0 ? Math.round(Number(preview.afterReportMinutes)) : 10);
const fmtReviewTime = (d) => formatETDateTime(d, { weekday: "short", hour: "numeric", minute: "2-digit" });
// The server's MAX_REVIEW_DELAY_MINUTES (complete-scheduled-service.js).
export const MAX_REVIEW_DELAY_MS = 30 * 24 * 60 * 60000;
// The first cadence tick after the 8 AM send window opens on `day` (an ET
// date); null with cadences off or when the server did not name the ticks.
function windowOpenTickISO(day, preview, opts) {
  const openISO = etDatetimeLocalToISO(`${etDateString(day)}T08:00`);
  return openISO ? nextCadenceTickISO(openISO, workerTickMinutes(preview), opts) : null;
}
// The minutes of the hour the worker that will pick the row up runs on: the
// cadence ticks (:14/:44) in cadence mode, the legacy scheduler's */15
// otherwise — both named by the server (codex #4140 r18 P2). Null when it
// did not name them, so no tick is promised.
function workerTickMinutes(preview) {
  if (!preview) return null;
  return (preview.reviewSequencesEnabled ? preview.cadenceTickMinutesOfHour : preview.legacyTickMinutesOfHour) || null;
}
const tickNoun = (preview) => (preview?.reviewSequencesEnabled ? "cadence tick" : "scheduler tick");
// The worker tick a send at `iso` is held to when it falls outside the
// 8 AM–8 PM window (8 PM exclusive): the first tick after the window opens
// that morning, or the next morning after an evening send. Null inside it.
function heldToWindowOpenISO(iso, preview) {
  const { hour } = etParts(new Date(iso));
  if (hour >= 8 && hour < 20) return null;
  return windowOpenTickISO(addETDays(new Date(iso), hour >= 20 ? 1 : 0), preview);
}
// The custom-time mode: the one whose hint parses operator input and has to
// reconcile it with the send window and the worker's ticks.
// A spring-forward gap wall clock (2:30 AM on the DST day) does not exist in
// ET: the client helper and the server's parseETDateTime resolve it to
// different instants, so the hint would promise a tick an hour off the real
// send (codex #4140 r24 P2). Reject it instead of guessing.
export const ET_GAP_TIME_MESSAGE = "That time does not exist in Eastern time (clocks spring forward) — choose another time.";
export function etWallClockExists(value, iso) {
  if (!iso) return false;
  const [, timePart = ""] = String(value).split("T");
  const [h, mi] = timePart.split(":").map(Number);
  const et = etParts(new Date(iso));
  return et.hour === h && et.minute === mi;
}
const REVIEW_TEXT_LAST_HOUR = 17;
export function customReviewTimingHint(reviewCustomAt, preview) {
  // The datetime-local value is an ET wall clock (the server parses it with
  // parseETDateTime) — never `new Date(value)`, which reads it in the
  // browser's zone (codex #4140 r1).
  const { smsSendWindowEnabled: windowOn, reviewSequencesEnabled: cadence } = preview || {};
  const iso = etDatetimeLocalToISO(reviewCustomAt);
  if (!iso) return "Choose a time for the review text.";
  if (!etWallClockExists(reviewCustomAt, iso)) return ET_GAP_TIME_MESSAGE;
  // The server clamps every review delay to 30 days after completion
  // (MAX_REVIEW_DELAY_MINUTES): a later date would send ~30 days out, not
  // on the chosen day. Say so instead of promising the date (codex #4140 r10 P2).
  if (new Date(iso).getTime() > Date.now() + MAX_REVIEW_DELAY_MS) return `Review times can be at most 30 days after completion (by ${fmtReviewTime(new Date(Date.now() + MAX_REVIEW_DELAY_MS))}) — choose an earlier time.`;
  // Automated texts only go 8 AM–8 PM ET (the send window): a custom time
  // outside it is held to the next window (codex #4140 r3) — but only
  // while GATE_SMS_SEND_WINDOW is on. With the gate dark the server's
  // checkSendWindow passes everything, so the copy must not promise a
  // hold it will not get (codex #4140 r4 P2). The preview says which.
  // In cadence mode the custom time is when the row becomes ELIGIBLE; the
  // worker runs on fixed ticks (:14/:44, sent by the preview), so 4:45 PM
  // cannot text before 5:14 PM. Say the tick, not the wish (codex #4140 r5).
  // `after: true`: the server turns the chosen time into a whole-minute delay
  // and rebuilds the eligibility instant from a later Date.now(), so the row
  // becomes eligible just AFTER the chosen minute — a time typed exactly on
  // :14 goes out at :44 (codex #4140 r6).
  // The legacy */15 scheduler has the same shape (r18 P2).
  const tick = nextCadenceTickISO(iso, workerTickMinutes(preview), { after: true }) || iso; // iso: no tick is known
  // The window is checked on the TICK when there is one: 7:50 PM is inside
  // the window but its 8:14 PM tick is not, and the validator holds that
  // send to the next morning (codex #4140 r8). 8:00 PM is exclusive.
  const { hour: sendHour } = etParts(new Date(tick));
  // Cadence review texts stop at 5 PM ET (review-request.js eveningCutoffRetryAt): a later one goes at 10 the next morning.
  if (cadence && sendHour >= REVIEW_TEXT_LAST_HOUR) return "Review texts stop at 5 PM, so this one goes out the next morning, a little after 10 AM.";
  if (windowOn && (sendHour < 8 || sendHour >= 20)) {
    // The window opens at 8:00; in cadence mode the worker's first tick
    // after that is 8:14 (codex #4140 r7).
    const openTick = heldToWindowOpenISO(tick, preview);
    const textHint = openTick
      ? `Review text is held for the 8 AM–8 PM window — it goes out at the first ${tickNoun(preview)} after 8 AM following ${fmtReviewTime(iso)}, about ${fmtReviewTime(openTick)}.`
      : `Review text is held for the 8 AM–8 PM window — it goes out at the next 8 AM after ${fmtReviewTime(iso)}.`;
    if (cadence) {
      return `${textHint} If the cadence uses email instead, it can send at the next cadence tick${tick !== iso ? `, about ${fmtReviewTime(tick)}` : ""}, without waiting for the SMS window.`;
    }
    return textHint;
  }
  if (tick !== iso) return `Review text goes out separately at the next ${tickNoun(preview)} after ${fmtReviewTime(iso)} — about ${fmtReviewTime(tick)}.`;
  return `Review text goes out separately ${fmtReviewTime(iso)}.`;
}

// The first worker tick on or after `iso` (ticks are minutes of the hour; every
// ET offset is a whole hour, so UTC minutes are the same minutes). Null when
// the server did not name the ticks.
function nextCadenceTickISO(iso, tickMinutes, { after = false } = {}) {
  if (!Array.isArray(tickMinutes) || !tickMinutes.length) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const minute = d.getUTCMinutes();
  // `after`: the eligibility instant lands strictly after this minute.
  const pastTheMinute = after || d.getUTCSeconds() > 0 || d.getUTCMilliseconds() > 0;
  const next = tickMinutes.find((m) => m > minute || (m === minute && !pastTheMinute));
  const t = new Date(d.getTime());
  t.setUTCSeconds(0, 0);
  if (next != null) t.setUTCMinutes(next);
  else t.setUTCHours(t.getUTCHours() + 1, tickMinutes[0]);
  return t.toISOString();
}

// The key two "Automatic" previews are compared by: the server's `bucket`,
// the rule behind the time (a relative answer's instant moves every request).
export const reviewPreviewBucket = (preview) => preview?.bucket ?? null;

// Human copy for a re-entry stepper value ("No wait", "45 min", "2 hr",
// "2 hr 15 min"). Minutes only — the steppers clamp to 0..1440.
export function formatReentryStepperMinutes(min) {
  const n = Math.max(0, Math.round(Number(min) || 0));
  if (n === 0) return "No wait";
  const hr = Math.floor(n / 60);
  const rem = n % 60;
  if (!hr) return `${n} min`;
  return rem ? `${hr} hr ${rem} min` : `${hr} hr`;
}

// timeOnSite fragment of the completion POST body. The panel's running
// `elapsed` derives from the visit's ORIGINAL check-in — for a stale on_site
// row that's days or weeks — and the server books any submitted timeOnSite
// as explicit operator input (persisted service duration + job-costing
// labor). Under a backdated closeout only an operator-TYPED positive number
// of minutes may travel; blank/invalid omits the key so the duration stays
// unknown. On a live completion the wire contract is TYPE-based: a NUMBER
// is an admin-typed override of the running timer (validated 1..720 —
// out-of-range falls back to the elapsed string so a stray value never
// ships as operator input; handleSubmit blocks it with an alert first), a
// string is the auto-elapsed timer, recorded exactly as before. A prepared
// combined-visit form omits only that automatic string so packet save can
// allocate the shared canonical duration across members; explicit numeric
// operator input remains attached to its member.
export function completionTimeOnSiteBody({ backfill, typedMinutes, elapsed, adjustedMinutes = "", preparing = false }) {
  if (!backfill) {
    const trimmed = String(adjustedMinutes ?? "").trim();
    if (trimmed !== "") {
      const minutes = Math.round(Number(trimmed));
      if (Number.isFinite(minutes) && minutes >= 1 && minutes <= 720) {
        return { timeOnSite: minutes };
      }
    }
    return preparing ? {} : { timeOnSite: elapsed };
  }
  const minutes = Math.round(Number(typedMinutes));
  return Number.isFinite(minutes) && minutes > 0 ? { timeOnSite: minutes } : {};
}

// Why the review ask will not go out for this completion, or null when it
// follows the operator's toggle. "backfill" mirrors the server forcing
// requestReview=false under a backdated quiet closeout — with the reason set,
// the review checkbox shows the suppressed state and the custom-review-time
// validation never blocks a submit the server would silence anyway.
// GATE_REVIEW_LATE_CLOSE_ASK: `lateCloseAskKept` (the send-time preview says a closeout made now is
// within 7 days of the worked day) lifts only that reason; the other reasons still apply.
export function completionReviewSuppressionReason({
  isIncompleteVisit = false,
  backfillQuietCloseout = false,
  lateCloseAskKept = false,
  oneTimeRecapOnly = false,
  visitOutcome = "completed",
  customerConcernInteraction = false,
  alreadyReviewed = false,
} = {}) {
  if (isIncompleteVisit) return "incomplete";
  // The one-time recap closeout has its own review rule, so the late-close ask never lifts it.
  // Only a completed visit keeps the ask (the server's rule): inspection-only and follow-up outcomes stay suppressed.
  if (backfillQuietCloseout && !(lateCloseAskKept === true && !oneTimeRecapOnly && visitOutcome === "completed")) return "backfill";
  if (visitOutcome === "customer_declined") return "customer_declined";
  if (visitOutcome === "customer_concern" || customerConcernInteraction) {
    return "customer_concern";
  }
  // GATE_REVIEW_ALREADY_REVIEWED: the server says the customer is marked as already reviewed, the mark
  // every review ask skips on, so the box shows that instead of an ask that would never go out.
  if (alreadyReviewed) return ALREADY_REVIEWED_SUPPRESSION;
  // NOTE (coverage fix, 2026-07-30): an invoiced completion is deliberately
  // NOT a client-side suppression anymore. The server owns the invoice rule —
  // a completion-time ask is blocked only while the invoice is UNPAID
  // (admin-dispatch effectiveRequestReview), and the paid-invoice webhook
  // queues the ask when payment lands. The old blanket willInvoice=false here
  // posted requestReview=false, which killed the ask on BOTH sides — including
  // completions paid on the spot — and drove review coverage to near zero.
  return null;
}

export function completionWillReview({
  oneTimeRecapOnly = false,
  requestReview = true,
  reviewSuppressionReason = null,
} = {}) {
  return (oneTimeRecapOnly || !!requestReview) && !reviewSuppressionReason;
}

// The path of the server preview of the "Automatic" send time (GET /admin/reviews/send-time-preview).
// `serviceId` (optional) lets the server say whether this visit's customer was never asked
// (`firstReviewAsk`); without it the path is unchanged.
export const reviewSendPreviewPath = (serviceType, serviceId) => `/admin/reviews/send-time-preview?${new URLSearchParams({ serviceType: serviceType || "", ...(serviceId ? { serviceId: String(serviceId) } : {}) })}`;

// First review ask (owner 2026-10-26): a customer never asked for a
// review sees the box as "First review ask", on and kept on. The tech may turn it off only with a
// confirmed reason: "Complaint on site", and (GATE_REVIEW_ALREADY_REVIEWED, owner 2026-11-04)
// "Already left a review", which also marks the customer reviewed. The server keeps the ask on without one.
export const FIRST_REVIEW_ASK_LABEL = "First review ask";
export const COMPLAINT_ON_SITE_REASON = "complaint_on_site";
export const ALREADY_LEFT_REVIEW_REASON = "already_left_review";
export const FIRST_ASK_OPT_OUT_REASONS = [COMPLAINT_ON_SITE_REASON, ALREADY_LEFT_REVIEW_REASON];
export const FIRST_ASK_OPT_OUT_PROMPT = "Turn off the first review ask? This customer was never asked for a review. The only reason to skip it is: Complaint on site.";
export const ALREADY_LEFT_REVIEW_PROMPT = "Turn off the first review ask? This customer was never asked for a review. Did they already leave a Google review? OK marks them as reviewed, and they get no more review texts. Cancel shows the other reason.";
export const COMPLAINT_ON_SITE_PROMPT = "Turn it off for a complaint on site? OK turns it off for this visit. Cancel keeps the first review ask on.";

// The client suppression reason for a customer marked as already reviewed (GATE_REVIEW_ALREADY_REVIEWED).
export const ALREADY_REVIEWED_SUPPRESSION = "already_reviewed";
export const ALREADY_REVIEWED_LABEL = "Already left a Google review";
// GATE_REVIEW_LATE_CLOSE_ASK: a backdated closeout within 7 days of the worked day still sends the review ask.
export const LATE_CLOSE_ASK_LABEL = "Keep the review request (closed within 7 days)";
// Shown when a fresh preview says a closeout that looked suppressed now keeps its review request; the operator confirms by submitting again.
export const LATE_CLOSE_NOW_KEPT_MESSAGE = "This closeout now keeps its review request (closed within 7 days). Check the review box, then submit again.";

// The label of the review box: the suppressed, included and plain wordings are today's.
// `reviewedOn` ('YYYY-MM-DD' or null) dates the already-reviewed label.
export function reviewBoxLabel({ reviewSuppressionReason, oneTimeRecapOnly, firstAsk, reviewedOn = null, lateCloseAskKept = false, willReview = false }) {
  if (reviewSuppressionReason === ALREADY_REVIEWED_SUPPRESSION) {
    const on = formatETDateOnly(reviewedOn, { month: "short", day: "numeric", year: "numeric" });
    return on ? `${ALREADY_REVIEWED_LABEL} (${on})` : ALREADY_REVIEWED_LABEL;
  }
  if (reviewSuppressionReason) return "Review request suppressed";
  if (oneTimeRecapOnly) return "Review request included";
  if (lateCloseAskKept === true && willReview === true && !firstAsk) return LATE_CLOSE_ASK_LABEL;
  return firstAsk ? FIRST_REVIEW_ASK_LABEL : "Send review request";
}

// The line under the "Backdated closeout" checkbox. Checked, it promises no customer messages, except the review ask
// when the closeout keeps it (GATE_REVIEW_LATE_CLOSE_ASK) and the review box is on.
export function backfillCheckboxHint({ backfillCloseout = false, reviewAskGoes = false } = {}) {
  if (!backfillCloseout) return "Unchecked: completes as today with the normal customer messages.";
  return reviewAskGoes === true
    ? "Records to the visit day. Skips the completion text, report email and auto-charge; a separate review request may still go."
    : "Records to the visit day, sends no customer messages, and skips auto-charge.";
}

// Runs `start(signal)` and gives its answer, or null when it fails or `timeoutMs` passes first (the request is aborted): a stalled
// submit-time preview read then takes the unavailable path instead of leaving the closeout unsaved. No timeout = no signal.
export function withAbortTimeout(start, timeoutMs = 0) {
  const controller = timeoutMs > 0 && typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  return Promise.resolve()
    .then(() => start(controller ? controller.signal : undefined))
    .catch(() => null)
    .finally(() => { if (timer) clearTimeout(timer); });
}

// The one-shot send-time-preview read the panel makes while its review box is off. `apply(data)` gets each answer (null =
// a failed read) unless stopped. With `retry` (a backdated closeout, whose ask stays suppressed until an answer says
// otherwise) a failed read is read again every `intervalMs`, the normal poll's interval, until one answer lands. The returned
// function stops it: the box was unchecked, the panel closed, or the effect re-ran.
export function runPreviewReadWithRetry({ read, apply, retry = false, intervalMs = 60 * 1000 }) {
  let gone = false;
  let timer = null;
  const stopTimer = () => { if (timer !== null) { clearInterval(timer); timer = null; } };
  const attempt = () => read().then((data) => {
    if (gone) return;
    apply(data);
    if (previewAnswerSettled(data)) stopTimer();
  });
  attempt();
  if (retry) timer = setInterval(attempt, intervalMs);
  return () => { gone = true; stopTimer(); };
}

// The preview's own verdict on the first ask, only when the server sent one (no visit named: no key).
export const firstReviewAskFrom = (preview) => (typeof preview?.firstReviewAsk === "boolean" ? preview.firstReviewAsk : null);

// GATE_REVIEW_ALREADY_REVIEWED: the server's read that the customer is marked as already reviewed,
// as { reviewedOn }; null when it is not, or when the server sent no such key (gate off).
export const alreadyReviewedFrom = (preview) => {
  const value = preview?.alreadyReviewed;
  return value && typeof value === "object" ? { reviewedOn: typeof value.reviewedOn === "string" ? value.reviewedOn : null } : null;
};

// GATE_REVIEW_LATE_CLOSE_ASK: the preview's read that a backdated closeout made now keeps the review ask.
// Only a boolean true counts; no key (gate off), null (unknown) or a failed read is false: the box stays suppressed.
export const lateCloseAskKeptFrom = (preview) => preview?.lateCloseAskKept === true;
// A preview answer is settled unless the read failed (null) or the server could not read the visit (`lateCloseAskKept: null`:
// unknown, not a confirmed no). No key (gate off) is settled.
export const previewAnswerSettled = (preview) => !!preview && preview.lateCloseAskKept !== null;

// The off reasons the server honors for a first ask now: the known ones it lists, else only
// "Complaint on site" (gate off: no key).
export const firstAskReasonsFrom = (preview) => {
  const listed = Array.isArray(preview?.firstAskReasons) ? preview.firstAskReasons.filter((r) => FIRST_ASK_OPT_OUT_REASONS.includes(r)) : [];
  return listed.length ? listed : [COMPLAINT_ON_SITE_REASON];
};

// The reason a tech confirms for turning a first ask off, or null to keep it on. With the second
// reason on offer, "Already left a review" is asked first, then "Complaint on site".
export function firstAskOptOutChoices(reasons) {
  return reasons.includes(ALREADY_LEFT_REVIEW_REASON)
    ? [[ALREADY_LEFT_REVIEW_PROMPT, ALREADY_LEFT_REVIEW_REASON], [COMPLAINT_ON_SITE_PROMPT, COMPLAINT_ON_SITE_REASON]]
    : [[FIRST_ASK_OPT_OUT_PROMPT, COMPLAINT_ON_SITE_REASON]];
}

export function pickFirstAskOptOutReason(reasons, confirm) {
  return firstAskOptOutChoices(reasons).find(([message]) => confirm(message))?.[1] ?? null;
}

export async function pickFirstAskOptOutReasonAsync(reasons, confirmAsync) {
  for (const [message, reason] of firstAskOptOutChoices(reasons)) {
    if (await confirmAsync(message)) return reason;
  }
  return null;
}

// What the box does when toggled. A first ask turned off needs a confirmed reason; cancelling
// keeps it on. `pickOptOutReason()` returns the reason or null. Returns the next
// { requestReview, reviewOptOutReason }.
export function nextReviewChoice({ checked, firstAsk, pickOptOutReason }) {
  if (checked) return { requestReview: true, reviewOptOutReason: null };
  if (!firstAsk) return { requestReview: false, reviewOptOutReason: null };
  const reason = pickOptOutReason();
  return reason
    ? { requestReview: false, reviewOptOutReason: reason }
    : { requestReview: true, reviewOptOutReason: null };
}

// The body key beside requestReview:false that carries the reason; nothing otherwise.
export const reviewOptOutFields = ({ firstAsk, willReview, reviewOptOutReason }) => (firstAsk && !willReview && reviewOptOutReason ? { reviewOptOutReason } : {});

// The ET wall clock a "Tomorrow at 8 AM" or custom timing sends at; null for Automatic,
// customer-requested, a suppressed review and a one-time recap.
export function reviewScheduledForOf({ willReview, oneTimeRecapOnly = false, reviewTiming, reviewCustomAt }) {
  if (!willReview || oneTimeRecapOnly) return null;
  if (reviewTiming === "tomorrow_8") {
    return `${etDateString(addETDays(new Date(), 1))}T08:00`;
  }
  if (reviewTiming === "custom") return reviewCustomAt || null;
  return null;
}

// The explicit delay a timing posts: null when the choice is incomplete (custom, nothing valid
// typed), undefined for Automatic (no explicit delay: the server picks the smart send window).
export function reviewDelayMinutesOf({ willReview, oneTimeRecapOnly = false, reviewTiming, reviewCustomAt }) {
  if (!willReview) return null;
  if (oneTimeRecapOnly || reviewTiming === "customer_requested") return 0;
  if (reviewTiming === "custom") {
    const target = new Date(reviewCustomAt);
    return reviewCustomAt && !Number.isNaN(target.getTime()) ? 0 : null;
  }
  if (reviewTiming === "tomorrow_8") return 0;
  return undefined;
}

// The submit-time check of a custom review time: the problem in words, or null when it stands.
// The ONLY time-dependent pre-submit gate (the datetime-local value is an ET wall clock, as the
// server parses it, never `new Date(value)`, which reads it in the browser's zone: codex #4140 r13 P1).
export function customReviewTimeProblem(reviewCustomAt) {
  const targetISO = etDatetimeLocalToISO(reviewCustomAt);
  const target = new Date(targetISO || NaN);
  if (!reviewCustomAt || Number.isNaN(target.getTime()) || target.getTime() <= Date.now()) {
    return "Choose a future review request time.";
  }
  if (!etWallClockExists(reviewCustomAt, targetISO)) return ET_GAP_TIME_MESSAGE;
  // The server clamps to 30 days; a later time would silently move (codex #4140 r10 P2).
  if (target.getTime() > Date.now() + MAX_REVIEW_DELAY_MS) {
    return "The review request time can be at most 30 days after completion.";
  }
  return null;
}

// A submit-time preview re-check is one at a time: true when this call took it, false while another is still pending
// (the caller then returns, so a second tap never submits behind it). The caller clears `ref.current` when its read ends.
export function claimPreviewRecheck(ref) {
  if (ref.current) return false;
  ref.current = true;
  return true;
}

// Shown when the submit-time re-check could not read the visit (`lateCloseAskKept: null`): not the same as "past 3 days".
export const LATE_CLOSE_UNAVAILABLE_MESSAGE = "The review check is unavailable right now. If you submit again, this closeout is saved with the review request off.";

// The late-close part of the submit verdict (GATE_REVIEW_LATE_CLOSE_ASK). `lateCloseShown` is the verdict the box shows
// (true/false), or null when this is not a backdated closeout. A backdated closeout whose verdict changed since the box was shown
// changes the displayed review choice: the operator sees it and submits again. A failed re-check (no answer) and an unknown answer
// (null) are the same: the review check is unavailable, the page clears the verdict, and the next submit goes suppressed.
function lateCloseSubmitNotice({ fresh, shown, lateCloseShown }) {
  if (lateCloseShown === true && (!fresh || fresh.lateCloseAskKept === null)) {
    return { message: LATE_CLOSE_UNAVAILABLE_MESSAGE, ...(!fresh ? { noticed: true, dropShown: !!shown } : {}) };
  }
  if (fresh && typeof lateCloseShown === "boolean" && lateCloseAskKeptFrom(fresh) !== lateCloseShown) {
    return { message: lateCloseShown
      ? "This closeout is now past the 3 days after the visit, so no review request will be sent. Submit again to confirm."
      : LATE_CLOSE_NOW_KEPT_MESSAGE };
  }
  return null;
}

// What to do with the fresh send-time preview read at submit, against the one the screen shows
// (`shown`): null to go on, else { message, noticed, dropShown }. A bucket change of an Automatic
// time needs the operator's second look; a failed re-check stops ONCE (`failureNoticed`), after
// which the submit proceeds and the server computes the window itself (codex #4140 r3, r13, r18).
// `reportTextExpected` false (texting off, no phone): no report text anchors the ask, so the
// server uses the smart window even when the preview offered the after-report time.
export function reviewPreviewSubmitVerdict({ reviewTiming, fresh, shown, failureNoticed, reportTextExpected = true, lateCloseShown = null }) {
  const lateClose = lateCloseSubmitNotice({ fresh, shown, lateCloseShown });
  if (lateClose) return lateClose;
  if (reviewTiming === "auto" && fresh && shown && reviewPreviewBucket(fresh) !== reviewPreviewBucket(shown)) {
    return { message: `The automatic review time changed to ${formatETDateTime(fresh.at, { weekday: "short", hour: "numeric", minute: "2-digit" })}. Submit again to confirm.` };
  }
  if (!fresh && !failureNoticed) {
    return {
      noticed: true,
      dropShown: !!shown,
      message: reviewTiming === "auto" && shown
        ? `The automatic review time could not be re-checked. The server will pick the ${shown.afterReport === true && reportTextExpected ? "time after the report text" : "smart send window"} — submit again to continue.`
        : "Whether automated review texts can send could not be checked. If the scheduler is off nothing sends; the choice is still recorded on this visit. Submit again to continue.",
    };
  }
  return null;
}

// Whether the completion can send a report text at all: texting on and a phone that is not
// known to be missing (undefined reads as yes).
export function completionReportTextExpected({ effectiveSendSms, customerPhone }) {
  return !!effectiveSendSms && customerPhone !== "" && customerPhone !== null;
}

// The hint under the review timing, and whether the review link rides inside the completion
// text (the server's shouldBundleReview as far as it is known before the completion exists).
// An unpaid invoice's completion text carries its pay link, so the review link never rides in it
// (the server's shouldBundleReview); the ask follows as its own text.
// The one-time recap path is exempt server-side (recapReviewOnly) and stays exempt here.
// `customerPhone` (the schedule payload's) tells whether a report text can go at all;
// unknown (undefined) reads as yes, as before.
export function completionReviewHint({ willReview, oneTimeRecapOnly = false, effectiveSendSms, reviewTiming, reviewCustomAt, preview, previewStatus, reviewAwaitsPayment, customerPhone }) {
  const bundled = willReview
    && effectiveSendSms
    && (oneTimeRecapOnly
      || (reviewTiming === "customer_requested"
        && preview?.bundlesImmediateAsk === true
        && !reviewAwaitsPayment));
  const text = willReview && !oneTimeRecapOnly
    ? reviewTimingHint({ reviewTiming, reviewCustomAt, preview, previewStatus, bundled, reportTextExpected: completionReportTextExpected({ effectiveSendSms, customerPhone }) })
    : "";
  return { text, bundled };
}
