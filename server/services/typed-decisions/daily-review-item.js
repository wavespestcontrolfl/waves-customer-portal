/**
 * Daily review list helper for typed decisions (dark behind GATE_TYPED_DECISIONS).
 *
 * Owner 2026-12-01 ("yes to all"): typed-decision grading runs strictly from the
 * Mac terminal (typed-label-nightly) and the portal's Typed review tab is retired.
 * runDailyReviewItem no longer raises a daily admin row; it closes any remaining
 * standing `typed-decisions-review:` rows instead.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { typedDecisionsLive } = require('../../config/feature-gates');
const { providerLabel, DECISION_PROVIDERS } = require('./packages');
const { etDateString, addETDays, parseETDateTime } = require('../../utils/datetime-et');

const CATEGORY = 'typed_decisions';
const KEY_PREFIX = 'typed-decisions-review:';
const SAMPLED = ['disagreement', 'random_audit'];
const LINK = '/admin/agents?tab=activity';
// In the order a line names them: the live system first.
const LIVE_LABELS = { production: 'live system', rules: 'live rules', deep_judge: "Claude's check" };
const LIVE_ORDER = Object.keys(LIVE_LABELS);

// Each package question in a few plain words (packages.js holds the full wording the models get).
// A question missing here reads as its ids.
const PLAIN_QUESTIONS = {
  call_judge: {
    is_lead: 'Was the call a sales lead?',
    is_spam: 'Was the call spam, a robocall or a sales pitch?',
    is_voicemail: 'Was the call a voicemail?',
    appointment_agreed: 'Did the call set a firm appointment?',
    quote_promised: 'Did staff promise to send a quote?',
    complaint: 'Did the caller complain about our service?',
  },
  sms_courtesy: { is_courtesy_only: 'Was the text only a thank-you or an OK?' },
  sms_reschedule: { wants_visit_change: 'Did the text ask to move, skip or cancel a visit?' },
  call_gate_checks: {
    service_unclear: 'Did the caller want service but not say which one?',
    reschedule_committed: 'Did staff move a booked visit to a new day and time?',
    promise_open: 'Did staff promise a callback, a quote or a visit time?',
  },
  sms_solicitation: { is_solicitation: 'Was the text a business pitching something to Waves?' },
  voicemail: {
    callback_requested: 'Did the caller ask for a call or text back?',
    needs_attention_today: 'Did the voicemail need a person the same day?',
    is_vendor_or_spam: 'Was the voicemail spam or a sales pitch?',
  },
  visit_access: {
    dog_on_property: 'Is there a dog or other loose animal at the property?',
    needs_code_key_or_person: 'Does the technician need a code, a key or a person to get in?',
    contact_before_arrival: 'Did the customer ask us to call, text or knock first?',
    person_home_needs_notice: 'Does someone at the home need notice or care first?',
    past_access_problem: 'Did a past visit have an access problem?',
    access_fact_not_on_file: 'Did the customer text a code, gate, key or pet that is not on file?',
  },
  photo_privacy: {
    shows_face: 'Does the photo show a face?',
    shows_person: 'Does the photo show a person?',
    shows_address_text: 'Does the photo show a house number or street sign?',
    shows_license_plate: 'Does the photo show a license plate?',
    shows_child: 'Does the photo show a child?',
    shows_pet: 'Does the photo show a pet?',
  },
  ask_waves_safety: {
    safety_claim: 'Did the chat reply call a treatment safe?',
    access_timing: 'Did the chat reply say when people or pets can go back?',
  },
  lawn_result_timing: { states_result_timing: 'Does the lawn report line say when results will show?' },
};

const parse = (value) => {
  if (value && typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return null; }
};
const plain = (text) => String(text).replace(/_/g, ' ');
const rank = (list, item) => (list.includes(item) ? list.indexOf(item) : list.length);

// "yes (84% sure)": how sure the model is of the answer it gave (p is its chance of yes).
function describeAnswer(answer) {
  if (!answer) return 'gave no answer';
  if (typeof answer.yes === 'boolean') {
    const said = answer.yes ? 'yes' : 'no';
    const p = answer.p === null || answer.p === undefined ? NaN : Number(answer.p);
    return Number.isFinite(p) ? `${said} (${Math.round((answer.yes ? p : 1 - p) * 100)}% sure)` : said;
  }
  if (typeof answer.choice === 'string') return plain(answer.choice);
  if (answer.score !== undefined) return `score ${answer.score}`;
  return 'gave an unreadable answer';
}

const describeLive = (value) => (typeof value === 'boolean' ? (value ? 'yes' : 'no') : plain(value));

// One case in plain words. `answers` maps each test AI to its answer to this case, labeled or not, so a
// case listed because the test AIs differ says so even when this row's answer matches the live one.
// The provider's own name (Jev, Clef): a row is never attributed to a model that did not answer it.
function describeCase(row, answers = new Map()) {
  const byProvider = new Map(answers);
  if (!byProvider.has(row.provider)) byProvider.set(row.provider, parse(row.jev_answer));
  const ai = [...byProvider.keys()].sort((a, b) => rank(DECISION_PROVIDERS, a) - rank(DECISION_PROVIDERS, b))
    .map((provider) => `${providerLabel(provider)} ${describeAnswer(byProvider.get(provider))}`);
  const live = Object.entries(parse(row.baseline_answers) || {})
    .filter(([, value]) => value !== null && value !== undefined)
    .sort(([a], [b]) => rank(LIVE_ORDER, a) - rank(LIVE_ORDER, b))
    .map(([name, value]) => `${LIVE_LABELS[name] || plain(name)} ${describeLive(value)}`).join(', ');
  const question = PLAIN_QUESTIONS[row.capability]?.[row.question_id] || `${plain(row.capability)}: ${plain(row.question_id)}?`;
  return `${question} ${ai.join(', ')}. ${live ? `${live.charAt(0).toUpperCase()}${live.slice(1)}.` : 'No live answer.'}`;
}

// The row lists what is STILL waiting, not one calendar day: rows stay in
// it until labeled, so a day whose alert failed to persist is picked up the
// next morning, and a row that a later nightly re-record turned into a
// disagreement (it keeps its first created_at) still reaches the list.
const REVIEW_WINDOW_DAYS = 14;
function windowStart(now) {
  return parseETDateTime(`${etDateString(addETDays(now, -REVIEW_WINDOW_DAYS))}T00:00:00`);
}

const CLOSE_RESOLUTIONS = {
  reviews_labeled: 'Every case from the AI test is graded',
  reviews_moved_to_terminal: 'Typed AI-test review moved to terminal',
};

// Close standing review rows (docs/admin-notifications.md: the emitter clears
// completed work). `keep` is today's key when a fresh row was just raised.
async function closeReviewItems(conn, now, reason, keep = null) {
  const episodes = require('../admin-alert-episodes');
  const keys = (await episodes.openAdminAlertKeys(conn, KEY_PREFIX)).filter((k) => k !== keep);
  if (!keys.length) return 0;
  return Number(await episodes.closeAdminAlertKeys(conn, keys, reason, {
    now,
    resolution: CLOSE_RESOLUTIONS[reason] || 'Replaced by a newer list',
  })) || 0;
}

// After a label: when nothing sampled is still waiting in the review window,
// the standing row is done (doneWhen reviews_labeled).
async function closeIfQueueEmpty({ now = new Date(), conn = db } = {}) {
  const waiting = await conn('decision_reviews')
    .where({ label_status: 'unreviewed' }).whereIn('sampled_for', SAMPLED)
    .where('created_at', '>=', windowStart(now)).first('id');
  if (waiting) return 0;
  return closeReviewItems(conn, now, 'reviews_labeled');
}

async function runDailyReviewItem({ now = new Date(), conn = db } = {}) {
  if (!typedDecisionsLive()) return { raised: false, reason: 'gate_off' };
  await closeReviewItems(conn, now, 'reviews_moved_to_terminal')
    .catch((err) => logger.warn(`[typed-decisions] review item close failed: ${err.message}`));
  return { raised: false, reason: 'retired_to_terminal' };
}

module.exports = { runDailyReviewItem, closeIfQueueEmpty, describeCase, CATEGORY, LINK, REVIEW_WINDOW_DAYS, KEY_PREFIX };
