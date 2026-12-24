/**
 * TechNoticeFeed
 *
 * Polls /api/tech/notifications every 10s while the page is visible and renders
 * one card per alert (TechNoticeCards.jsx says what each one shows and which
 * buttons it offers; useNoticeActions.jsx is what the buttons do). This file
 * owns which alerts are on screen, when one counts as seen, and dismissing.
 * Every card but the storm and heat ones stays until the tech taps the X.
 *
 * Mount once per page (TechHomePage, FieldNotices). `placement` decides where the cards sit
 * (owner 2026-10-05, after phone screenshots of notices covering the screen):
 *   - 'page' (default; the Today overview): every card renders in the page
 *     flow at the top, so the tech scrolls past them. No overlay.
 *   - 'elsewhere' (Tools, More, an open visit): nothing floats; every card
 *     waits on Today, and one small line at the top says how many there are
 *     and links there.
 *
 * Audit focus:
 * - Polling cleanup: confirm the 10s interval is cleared on unmount and
 *   doesn't leak across navigations / fast remounts.
 * - Network failure: a request that fails should not halt subsequent
 *   polls; verify the error path swallows quietly and resumes.
 * - Notification dedupe: if the same notification id arrives twice
 *   (server retry, late ack), do we render two cards?
 * - Auto-dismiss timer (REMINDER_AUTODISMISS_MS): it starts only once the card
 *   has been seen (SeenOnScreen: visible on screen for SEEN_DWELL_MS, or
 *   tapped). An unseen card never expires on the clock and stays unread on
 *   the server. If the user dismisses manually before the timer fires,
 *   confirm we clear the pending timeout to avoid a late-firing dismiss
 *   racing with a fresh notification.
 * - Backgrounded tab behavior: when the tech's phone backgrounds the
 *   tab, polls pause. On resume, do we catch up correctly? Skipped
 *   notifications during the gap should still render once.
 */
import { useEffect, useMemo, useState, useRef, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { getAdminAuthToken } from '../../lib/adminAuth';
import useVisiblePageRefresh from '../../hooks/useVisiblePageRefresh';
import { useTechBasePath } from './techBasePath';
import { adminFetch } from '../../utils/admin-fetch';
import TechNotice from './TechNoticeCards';
import useNoticeActions from './useNoticeActions';
import useNoticeUndo from './useNoticeUndo';

const API = import.meta.env.VITE_API_URL || '';
const POLL_MS = 10_000;
// Timed cards (storm) keep their clock, but it starts when the
// tech has SEEN the card, not when it arrived (owner 2026-10-06, "keep
// notices"): a card scrolled past or opened on a locked phone used to be
// marked read after 5 minutes unseen.
const REMINDER_AUTODISMISS_MS = 5 * 60 * 1000;
// Seen = at least half the card (or half the screen, for a tall card) in view
// and not covered, continuously for this long on a visible page, or a tap.
const SEEN_VISIBLE_RATIO = 0.5;
const SEEN_DWELL_MS = 1500;
const SEEN_SAMPLE_MS = 250;
const MAX_STORM_CARDS = 2;
// Visit cards never auto-dismiss, so a bulk assign or day swap could stack
// dozens over the storm warnings: same cap + summary line as storms, newest
// first, and storm warnings always render above them.
const MAX_VISIT_CARDS = 2;

// Visit cards are the tech's record of a schedule change; they never
// auto-dismiss (the 5-min reminder timer would mark them read unseen).
const VISIT_TYPES = new Set(['visit_assigned', 'visit_unassigned', 'visit_rescheduled', 'visit_cancelled']);
// A text on the tech's own line is kept the same way, and shares the cap.
const TEXT_TYPES = new Set(['tech_line_sms']);
// A missing-departure/arrival warning (no-show-detector.js) never
// auto-dismisses either — it identifies a visit that still needs an
// en_route/arrived stamp, so it stays until the tech taps the X (or the
// server-side alert clears and the card falls out of the poll).
const TRACKING_TYPES = new Set(['follow_through_tracking']);
// The evening open-visits reminder (tech-open-visit-nudge.js) is kept too: it is
// the durable copy when the push reaches no device. The 9 PM clock-out
// reminder and the 11 PM automatic clock-out notice (time-tracking-crons.js,
// GATE_SHIFT_CLOSE_REVIEW) use the same card: headline + server message. So does the one
// summary card a series handover sends the new technician (ops/agents/second-tech-handover-execute.js).
const NUDGE_TYPES = new Set(['tech_open_visit_nudge', 'tech_clock_out_reminder', 'tech_clock_notice', 'tech_auto_clock_out', 'series_handover', 'schedule_block_reminder', 'truck_left_stop', 'onsite_assessment_visit1']);
// A customer's visit-prep photo submission (visit-prep-tech-alert.js) —
// kept until the X the same way, so it isn't lost to the 5-min auto-
// dismiss timer before the tech has opened the stop.
const PHOTO_TYPES = new Set(['customer_visit_photos']);
// A lawn visit's watering text went to no customer because the products clash
// (lawn-watering-sms.js, GATE_LAWN_WATERING_EVERY_VISIT): the tech waters the
// product in on site. Kept until the X like the visit cards.
const WATERING_NOTE_TYPES = new Set(['lawn_watering_tech_note']);
// Types this component has a card for. Anything else in the feed (e.g. the
// legacy `new_appointment` from admin-schedule "Notify technician") has no
// card: it is never shown, so it can never be seen. It keeps the pre-seen
// behaviour (marked read on the 5-minute clock) so it cannot sit unread
// and eat the 20-row feed. Only rendered cards wait to be seen.
const TIMED_RENDERED_TYPES = new Set(['storm_watch_alert', 'weather_safety_advisory']);
const newestFirst = (a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0);
const timedNoticeKey = (n) => {
  const base = `${n.type}:${n.payload?.job_id || n.id}`;
  if (n.type !== 'weather_safety_advisory') return base;
  const cats = Array.isArray(n.payload?.advisories)
    ? n.payload.advisories.map((a) => a?.category || a?.event).filter(Boolean).sort().join(',')
    : '';
  return cats ? `${base}:${cats}` : base;
};
// The truck or the 11 PM close changed the shift, so an open time clock must read it again.
const clockMoved = (n) => n.type === 'tech_auto_clock_out' || (n.type === 'tech_clock_notice' && n.payload?.kind === 'truck_start');
const WIN_TYPES = new Set(['tech_win', 'scoreboard_win']);
const NOW_TYPES = new Set([...TEXT_TYPES, 'onsite_assessment_visit1', 'truck_left_stop']);
const KEPT_TYPES = new Set([...WIN_TYPES, ...VISIT_TYPES, ...TEXT_TYPES, ...TRACKING_TYPES, ...NUDGE_TYPES, ...PHOTO_TYPES, ...WATERING_NOTE_TYPES]);
async function apiPost(path, body) {
  const token = getAdminAuthToken();
  const res = await fetch(`${API}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  return res.ok ? res.json() : Promise.reject(await res.text());
}

async function apiGet(path) {
  const token = getAdminAuthToken();
  const res = await fetch(`${API}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  // A failed poll is skipped, not treated as an empty feed: the visit-card
  // reconcile below would otherwise clear every persistent card on a 5xx.
  return res.ok ? res.json() : Promise.reject(new Error(`${res.status}`));
}

function reconcileFeedCards(prev, notifications, fresh, seenIds, seenAt, replyStates) {
  const listed = new Set(notifications.map((n) => n.id));
  const refreshedCards = new Map(notifications.map((n) => [n.id, n]));
  const gone = prev.filter((n) => !listed.has(n.id) && !replyStates.has(n.id));
  gone.forEach((n) => { seenIds.delete(n.id); seenAt.delete(n.id); });
  let refreshed = false;
  const kept = prev.filter((n) => !gone.includes(n)).map((n) => {
    const latest = refreshedCards.get(n.id);
    if (!latest || (latest.type === n.type && latest.created_at === n.created_at && JSON.stringify([latest.payload, latest.visits]) === JSON.stringify([n.payload, n.visits]))) return n;
    refreshed = true;
    // A visit that left the technician's route takes its buttons with it.
    return { ...n, ...latest, visits: latest.visits };
  });
  return gone.length === 0 && fresh.length === 0 && !refreshed ? prev : [...kept, ...fresh];
}

// The cards that wait for a tap. `collapsed`: the page shows its own line for them (FieldNotices) and none show here.
// Storm and heat warnings are not among them, so they stay on screen. Neither is a visit with no departure or arrival
// marked ("Leave now"): it is never folded, capped or counted as folded (owner 2026-12-24).
function pickVisitCards(ranked, replyStates, collapsed) {
  // Now: a customer's text, a yes to treat today, a stop still open. Always shown; the rest wait behind the line.
  const urgent = ranked.filter((n) => NOW_TYPES.has(n.type));
  const rest = ranked.filter((n) => !NOW_TYPES.has(n.type));
  // Milestones wait until nothing else does, and then show one at a time.
  const work = rest.filter((n) => !WIN_TYPES.has(n.type));
  const shownRest = work.length ? work.slice(0, MAX_VISIT_CARDS) : rest.slice(0, 1);
  const shownVisits = [...urgent, ...(collapsed ? [] : shownRest)];
  // A text card with an open Reply stays on screen beside the capped cards:
  // newer cards must not unmount its compose box and lose the draft or a
  // send in flight (pre-push audit P1).
  const replying = rest.filter((n) => !shownVisits.includes(n) && replyStates.has(n.id));
  return { shownVisits, replying, laterCount: rest.length, hiddenVisitCount: collapsed ? 0 : ranked.length - shownVisits.length - replying.length };
}

// A reply or report being written on one card holds the buttons of the others. One that is only `kept` (sent) holds none.
const writing = (state) => Boolean(state?.open || state?.sending);
const heldByReply = (replyStates, id) => !writing(replyStates.get(id)) && [...replyStates.values()].some(writing);

// How many cards wait for a tap behind the page's own line.
function useNoticeCount(total, onCount) {
  useEffect(() => { onCount?.({ total }); }, [total, onCount]);
}

function useTrackingNoticesSync({ active, dismiss, loaded, error, refresh, onChange }) {
  useEffect(() => {
    if (!onChange) return;
    onChange({
      notices: active.filter((n) => TRACKING_TYPES.has(n.type)),
      dismiss, loaded, error, refresh,
    });
  }, [active, dismiss, loaded, error, refresh, onChange]);
}

function useNotificationPoll({ seenIds, seenAt, replyStatesRef, setActive }) {
  const [feedLoaded, setFeedLoaded] = useState(false);
  const [feedError, setFeedError] = useState(false);
  const pollSeqRef = useRef(0);
  const expiry = useRef();
  const hideWins = useCallback(() => setActive((prev) => reconcileFeedCards(prev,
    prev.filter((n) => !WIN_TYPES.has(n.type)), [], seenIds.current, seenAt.current, replyStatesRef.current)),
    [seenIds, seenAt, replyStatesRef, setActive]);
  useEffect(() => {
    const pause = (e) => { if (e.type === 'offline' || document.hidden) { pollSeqRef.current++; hideWins(); } };
    const events = new AbortController();
    window.addEventListener('offline', pause, { signal: events.signal });
    document.addEventListener('visibilitychange', pause, { signal: events.signal });
    return () => { clearTimeout(expiry.current); events.abort(); };
  }, [hideWins]);
  const poll = useCallback(async () => {
    const seq = ++pollSeqRef.current;
    const expiresAt = Date.now() + POLL_MS * 2;
    try {
      const { notifications = [] } = await apiGet('/api/tech/notifications');
      if (seq !== pollSeqRef.current) return;
      const fresh = notifications.filter((n) => !seenIds.current.has(n.id));
      fresh.forEach((n) => seenIds.current.add(n.id));
      if (fresh.some(clockMoved)) window.dispatchEvent(new CustomEvent('waves:time-clock-changed'));
      setActive((prev) => reconcileFeedCards(prev, notifications, fresh, seenIds.current, seenAt.current, replyStatesRef.current));
      clearTimeout(expiry.current);
      if (notifications.some((n) => WIN_TYPES.has(n.type))) expiry.current = setTimeout(hideWins, expiresAt - Date.now());
      setFeedError(false);
      setFeedLoaded(true);
    } catch {
      if (seq !== pollSeqRef.current) return;
      hideWins();
      setFeedError(true);
    }
  }, [seenIds, seenAt, replyStatesRef, setActive, hideWins]);
  return { feedLoaded, feedError, poll };
}

export default function TechNoticeFeed({ inlineScheduleChanges = false, placement = 'page', navigationBusy = false, techLine = null, request = adminFetch, onReplySending = null, onVisitMoved, onQuickMove, onEnRoute, onTrackingNoticesChange, collapsed, onCount, laterLine = null }) {
  const elsewhere = placement === 'elsewhere';
  const [active, setActive] = useState([]);
  const seenIds = useRef(new Set());
  // When the tech first saw each card (id → ms). A card with no entry has not
  // been seen and its auto-dismiss clock has not started.
  const seenAt = useRef(new Map());
  const [seenTick, setSeenTick] = useState(0);
  // Text cards whose Reply is open or sending (TextNotice), id -> { open, sending }: kept on screen past the
  // card cap below. A send in flight also holds the page's navigation (onReplySending -> Today's navigationBusy),
  // like the visit's own text, so opening a stop or another section cannot unmount the compose box mid-send.
  const [replyStates, setReplyStates] = useState(() => new Map());
  const setReplyState = useCallback((id, state) => {
    setReplyStates((prev) => {
      const cur = prev.get(id);
      const active = state.open || state.sending || state.kept;
      if (!active && !cur) return prev;
      if (cur && active && cur.open === state.open && cur.sending === state.sending && cur.kept === state.kept) return prev;
      const next = new Map(prev);
      if (active) next.set(id, state); else next.delete(id);
      return next;
    });
  }, []);
  // The poll reads this: a card whose Reply is open or sending stays even when the server feed stops listing it.
  const replyStatesRef = useRef(replyStates);
  useEffect(() => { replyStatesRef.current = replyStates; }, [replyStates]);
  const replySending = [...replyStates.values()].some((st) => st.sending);
  useEffect(() => { onReplySending?.(replySending); }, [replySending, onReplySending]);
  useEffect(() => () => onReplySending?.(false), [onReplySending]);
  const markSeen = useCallback((id) => {
    if (seenAt.current.has(id)) return;
    seenAt.current.set(id, Date.now());
    setSeenTick((t) => t + 1);
  }, []);

  const { feedLoaded, feedError, poll } = useNotificationPoll({ seenIds, seenAt, replyStatesRef, setActive });
  const { actions, callNote, dialogs } = useNoticeActions({ techLine, request, onVisitMoved, onChanged: poll, onQuickMove, onEnRoute });
  const tools = { actions, callNote, techLine, request, onReplyState: setReplyState };

  // One read on mount. After that the shared hook reads every POLL_MS only while
  // the page is visible and online, and once at once when the tech comes back
  // (tab shown, window focused, app resumed). A hidden tab or a phone in a
  // pocket makes no reads.
  useEffect(() => { poll(); }, [poll]);
  useVisiblePageRefresh(poll, { intervalMs: POLL_MS });

  // Storm cards are capped so a burst of alerts can never bury the home
  // screen: one card per stop (newest wins when the sweep re-alerts), at
  // most MAX_STORM_CARDS on screen, the rest summarized in one line.
  const { cards, hiddenStormCount, hiddenVisitCount, waitingCount, keptCount } = useMemo(() => {
    const stormByJob = new Map();
    const otherCards = [];
    const trackingCards = [];
    const visitCards = [];
    const inline = inlineScheduleChanges && active.some((n) => VISIT_TYPES.has(n.type));
    for (const n of active) {
      // Shown in the page instead (TechScheduleChanges), not floated here.
      if (inline && (VISIT_TYPES.has(n.type) || WIN_TYPES.has(n.type))) continue;
      if (TRACKING_TYPES.has(n.type)) { trackingCards.push(n); continue; }
      if (KEPT_TYPES.has(n.type)) { visitCards.push(n); continue; }
      if (!TIMED_RENDERED_TYPES.has(n.type)) { otherCards.push(n); continue; }
      const jobKey = timedNoticeKey(n);
      const prev = stormByJob.get(jobKey);
      if (!prev || new Date(n.created_at || 0) > new Date(prev.created_at || 0)) {
        stormByJob.set(jobKey, n);
      }
    }
    const stormAlerts = [...stormByJob.values()].sort(newestFirst);
    trackingCards.sort((a, b) => (b.payload?.stage || 1) - (a.payload?.stage || 1) || newestFirst(a, b));
    // Away from Today only those render; every other card is counted for the
    // "notices on Today" line and left unread.
    if (elsewhere) {
      return {
        cards: trackingCards,
        hiddenStormCount: 0, hiddenVisitCount: 0,
        waitingCount: visitCards.length + stormAlerts.length, keptCount: 0,
      };
    }
    const shownStorms = stormAlerts.slice(0, MAX_STORM_CARDS);
    const winLast = (n) => (WIN_TYPES.has(n.type) ? 1 : 0);
    const visitsRanked = visitCards.sort((a, b) => winLast(a) - winLast(b) || newestFirst(a, b));
    const { shownVisits, replying, hiddenVisitCount, laterCount } = pickVisitCards(visitsRanked, replyStates, collapsed);
    // Order: storm warnings (on a timer that marks them read), then the
    // persistent visit cards — nothing that can expire unseen ever sits below
    // something that waits for a tap.
    return {
      cards: [...otherCards, ...trackingCards, ...shownStorms, ...shownVisits, ...replying],
      hiddenStormCount: stormAlerts.length - shownStorms.length,
      hiddenVisitCount,
      waitingCount: 0, keptCount: laterCount,
    };
  }, [active, inlineScheduleChanges, elsewhere, replyStates, collapsed]);

  // Superseded same-stop storm alerts are duplicates of information the tech
  // IS seeing (the newest card for that stop) — mark them read immediately so
  // clearing the visible card doesn't promote each stale duplicate in turn.
  // Alerts for OTHER stops held back by the cap stay untouched/unread.
  useEffect(() => {
    const newestByJob = new Map();
    for (const n of active) {
      if (!TIMED_RENDERED_TYPES.has(n.type)) continue;
      const jobKey = timedNoticeKey(n);
      const prev = newestByJob.get(jobKey);
      if (!prev || new Date(n.created_at || 0) > new Date(prev.created_at || 0)) {
        newestByJob.set(jobKey, n);
      }
    }
    for (const n of active) {
      if (!TIMED_RENDERED_TYPES.has(n.type)) continue;
      const jobKey = timedNoticeKey(n);
      if (newestByJob.get(jobKey)?.id !== n.id) removeCard(n.id, { silent: true });
    }
  }, [active]);

  // Auto-dismiss timers — RENDERED and SEEN cards only. Storm alerts for other
  // stops held back by the cap must stay unread so they actually surface
  // later, and a card the tech has not yet seen must stay unread too: marking
  // either read here would hide it from every future unreadOnly poll without
  // the tech ever seeing it. The clock runs from the moment of first sight, so
  // a re-run of this effect (a new card arriving) never restarts it.
  useEffect(() => {
    const timers = cards
      .filter((n) => !KEPT_TYPES.has(n.type))
      .filter((n) => {
        // No card to see: its clock starts now (the pre-seen behaviour).
        if (!TIMED_RENDERED_TYPES.has(n.type) && !seenAt.current.has(n.id)) seenAt.current.set(n.id, Date.now());
        return seenAt.current.has(n.id);
      })
      .map((n) => {
        const left = Math.max(0, REMINDER_AUTODISMISS_MS - (Date.now() - seenAt.current.get(n.id)));
        return setTimeout(() => removeCard(n.id, { silent: true }), left);
      });
    return () => timers.forEach(clearTimeout);

  }, [cards, seenTick]);

  function removeCard(id, { silent } = {}) {
    setActive((prev) => prev.filter((n) => n.id !== id));
    if (!silent) {
      apiPost(`/api/tech/notifications/${id}/dismiss`).catch(() => {});
    } else {
      apiPost(`/api/tech/notifications/${id}/read`).catch(() => {});
    }
  }

  // The X on a kept card, and Undo.
  const { dismiss: dismissVisitCard, undoBar } = useNoticeUndo({ active, setActive, seenIds, post: apiPost, refresh: poll });

  useTrackingNoticesSync({ active, dismiss: dismissVisitCard, loaded: feedLoaded, error: feedError, refresh: poll, onChange: onTrackingNoticesChange });
  useNoticeCount(keptCount, onCount);

  // Only types with a card render (and wait to be seen); the rest ride the timer above.
  const shownCards = cards.filter((n) => TIMED_RENDERED_TYPES.has(n.type) || KEPT_TYPES.has(n.type));
  const drawCard = (n) => (
    <SeenOnScreen key={n.id} id={n.id} onSeen={markSeen}>
      <TechNotice n={n} tools={tools} busy={navigationBusy || heldByReply(replyStates, n.id)}
        onDismiss={() => (KEPT_TYPES.has(n.type) ? dismissVisitCard(n.id) : removeCard(n.id))} onDone={() => removeCard(n.id, { silent: true })} />
    </SeenOnScreen>
  );
  return (
    <>
      {dialogs}{undoBar}
      {elsewhere && waitingCount > 0 && <NoticesOnToday count={waitingCount} busy={navigationBusy} />}
      <NoticeStack cards={shownCards} drawCard={drawCard} laterLine={laterLine} hiddenVisitCount={hiddenVisitCount} hiddenStormCount={hiddenStormCount} />
    </>
  );
}

// What needs the technician now, then `laterLine` (the page's own line that folds the rest), then the rest.
const canWait = (n) => KEPT_TYPES.has(n.type) && !NOW_TYPES.has(n.type) && n.type !== 'follow_through_tracking';
function NoticeStack({ cards, drawCard, laterLine, hiddenVisitCount, hiddenStormCount }) {
  if (!cards.length && !hiddenVisitCount && !hiddenStormCount) return laterLine;
  return (
    <div data-testid="notice-stack" data-placement="page" className="tf-notice-stack">
      {cards.filter((n) => !canWait(n)).map(drawCard)}
      {laterLine}
      {cards.filter(canWait).map(drawCard)}
      {hiddenVisitCount > 0 && <p className="tf-notice-more" data-testid="visit-notice-more">{hiddenVisitCount} more {hiddenVisitCount === 1 ? 'notice' : 'notices'}. They show as you clear these.</p>}
      {hiddenStormCount > 0 && <p className="tf-notice-more">{hiddenStormCount} more storm watch{hiddenStormCount === 1 ? '' : 'es'}. They show as you clear these.</p>}
    </div>
  );
}

// Wraps one card and reports it SEEN once the tech has really had it on screen
// for a continuous SEEN_DWELL_MS: at least SEEN_VISIBLE_RATIO of the card (or
// of the viewport, for a card taller than the screen) shows and nothing sits on
// top of it. IntersectionObserver only says when the card is near the viewport:
// it ignores a modal or sheet drawn over the card and cannot express "half the
// viewport" for a tall card. So while the card is near the viewport and the page
// is visible, it is measured afresh (cardReallyInView) every SEEN_SAMPLE_MS, and
// the dwell clock starts over whenever a sample fails: a card covered for most
// of the dwell and uncovered just before the end does not count. Sampling stops
// when the card leaves the viewport or the page is hidden. A tap on the card
// counts too. A browser without IntersectionObserver samples on the same
// schedule.
function SeenOnScreen({ id, onSeen, children }) {
  const ref = useRef(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    let nearViewport = typeof IntersectionObserver === 'undefined';
    let sampler = null;
    let okSince = null;
    let done = false;
    const pageVisible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden';
    const sample = () => {
      if (done) return;
      if (!cardReallyInView(el)) { okSince = null; return; }
      if (okSince === null) okSince = Date.now();
      if (Date.now() - okSince >= SEEN_DWELL_MS) { done = true; stop(); onSeen(id); }
    };
    const stop = () => {
      if (sampler) { clearInterval(sampler); sampler = null; }
      okSince = null;
    };
    const evaluate = () => {
      if (done) return;
      if (nearViewport && pageVisible()) {
        if (!sampler) { sampler = setInterval(sample, SEEN_SAMPLE_MS); sample(); }
      } else {
        stop();
      }
    };
    let observer = null;
    if (!nearViewport) {
      observer = new IntersectionObserver((entries) => {
        const entry = entries[entries.length - 1];
        if (!entry) return;
        nearViewport = entry.isIntersecting;
        evaluate();
      }, { threshold: 0 });
      observer.observe(el);
    }
    document.addEventListener('visibilitychange', evaluate);
    evaluate();
    return () => {
      done = true;
      stop();
      document.removeEventListener('visibilitychange', evaluate);
      if (observer) observer.disconnect();
    };
  }, [id, onSeen]);
  return <div ref={ref} onClickCapture={() => onSeen(id)}>{children}</div>;
}

// Fresh measurement: the part of the card inside the viewport covers at least
// SEEN_VISIBLE_RATIO of the card, or of the viewport when the card is taller
// than half of it, and the element at the middle of that part belongs to the
// card (nothing fixed on top of it).
function cardReallyInView(el) {
  const rect = el.getBoundingClientRect();
  const viewportH = window.innerHeight || document.documentElement.clientHeight || 0;
  const viewportW = window.innerWidth || document.documentElement.clientWidth || 0;
  if (!(rect.width > 0 && rect.height > 0 && viewportH > 0 && viewportW > 0)) return false;
  const left = Math.max(rect.left, 0);
  const right = Math.min(rect.right, viewportW);
  const top = Math.max(rect.top, 0);
  const bottom = Math.min(rect.bottom, viewportH);
  if (right <= left || bottom <= top) return false;
  const shown = (right - left) * (bottom - top);
  const enough = shown >= rect.width * rect.height * SEEN_VISIBLE_RATIO
    || shown >= viewportW * viewportH * SEEN_VISIBLE_RATIO;
  if (!enough) return false;
  if (typeof document.elementFromPoint !== 'function') return true;
  const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
  return !!hit && el.contains(hit);
}

// "N notices on Today": the one in-page line shown away from Today for the
// cards that wait there. Held while a visit action is in flight, like the
// workspace's other links.
function NoticesOnToday({ count, busy }) {
  const base = useTechBasePath();
  return (
    <Link
      to={base}
      aria-disabled={busy || undefined}
      onClick={(event) => { if (busy) event.preventDefault(); }}
      data-testid="notices-on-today"
      style={{
        display: 'flex', alignItems: 'center', minHeight: 48, marginBottom: 12, padding: '0 14px', boxSizing: 'border-box',
        border: '1px solid var(--tf-line, #d7e4ef)', borderRadius: 14, background: 'var(--surface-primary, #ffffff)', color: 'var(--tf-body, #111827)',
        fontFamily: "'Roboto', system-ui, sans-serif", fontSize: 14, fontWeight: 500, textDecoration: 'none',
        opacity: busy ? 0.5 : 1,
      }}
    >
      {count} {count === 1 ? 'notice' : 'notices'} on Today
    </Link>
  );
}
