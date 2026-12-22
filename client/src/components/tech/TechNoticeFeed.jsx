/**
 * TechNoticeFeed
 *
 * Polls /api/tech/notifications every 10s while the page is visible and renders:
 *   - a visit card for `visit_assigned` / `visit_unassigned` /
 *     `visit_rescheduled` / `visit_cancelled` (tech-visit-notifications.js) —
 *     no auto-dismiss: it waits until the tech taps "Got it"
 *   - a text card for `tech_line_sms` (tech-line.js: a text to the tech's own
 *     Twilio line) — same kept-until-"Got it" rule and the same on-screen cap;
 *     Reply texts back from the tech's line when the card names a visit
 *   - a tracking card for `follow_through_tracking` (no-show-detector.js: a
 *     missing-departure/arrival warning on one of this tech's own visits) —
 *     same kept-until-"Got it" rule and cap, sharing the visit-card slot
 *   - an open-visits card for `tech_open_visit_nudge` (tech-open-visit-nudge.js:
 *     the 7 PM "visits from today still open" reminder for techs who aren't
 *     texted) — same kept-until-"Got it" rule and cap
 *   - a photo card for `customer_visit_photos` (visit-prep-tech-alert.js:
 *     a customer sent prep photos for a stop
 *     on this tech's route) — same kept-until-"Got it" rule and cap,
 *     sharing the visit-card slot
 *
 * Mount once inside TechHomePage. `placement` decides where the cards sit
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
import { formatETDateOnly } from '../../lib/timezone';
import { LineTextCompose } from '../../pages/tech/VisitBriefPanel';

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
// en_route/arrived stamp, so it stays until the tech taps "Got it" (or the
// server-side alert clears and the card falls out of the poll).
const TRACKING_TYPES = new Set(['follow_through_tracking']);
// The 7 PM open-visits reminder (tech-open-visit-nudge.js) is kept too: it is
// the durable copy when the push reaches no device. The 9 PM clock-out
// reminder and the 11 PM automatic clock-out notice (time-tracking-crons.js,
// GATE_SHIFT_CLOSE_REVIEW) use the same card: headline + server message. So does the one
// summary card a series handover sends the new technician (ops/agents/second-tech-handover-execute.js).
const NUDGE_TYPES = new Set(['tech_open_visit_nudge', 'tech_clock_out_reminder', 'tech_clock_notice', 'tech_auto_clock_out', 'series_handover', 'schedule_block_reminder']);
// A customer's visit-prep photo submission (visit-prep-tech-alert.js) —
// kept until "Got it" the same way, so it isn't lost to the 5-min auto-
// dismiss timer before the tech has opened the stop.
const PHOTO_TYPES = new Set(['customer_visit_photos']);
// A lawn visit's watering text went to no customer because the products clash
// (lawn-watering-sms.js, GATE_LAWN_WATERING_EVERY_VISIT): the tech waters the
// product in on site. Kept until "Got it" like the visit cards.
const WATERING_NOTE_TYPES = new Set(['lawn_watering_tech_note']);
// Types this component has a card for. Anything else in the feed (e.g. the
// legacy `new_appointment` from admin-schedule "Notify technician") has no
// card: it is never shown, so it can never be seen. It keeps the pre-seen
// behaviour (marked read on the 5-minute clock) so it cannot sit unread
// and eat the 20-row feed. Only rendered cards wait to be seen.
const TIMED_RENDERED_TYPES = new Set(['storm_watch_alert', 'weather_safety_advisory']);
const timedNoticeKey = (n) => {
  const base = `${n.type}:${n.payload?.job_id || n.id}`;
  if (n.type !== 'weather_safety_advisory') return base;
  const cats = Array.isArray(n.payload?.advisories)
    ? n.payload.advisories.map((a) => a?.category || a?.event).filter(Boolean).sort().join(',')
    : '';
  return cats ? `${base}:${cats}` : base;
};
const WIN_TYPES = new Set(['tech_win', 'scoreboard_win']);
const KEPT_TYPES = new Set([...WIN_TYPES, ...VISIT_TYPES, ...TEXT_TYPES, ...TRACKING_TYPES, ...NUDGE_TYPES, ...PHOTO_TYPES, ...WATERING_NOTE_TYPES]);
// One look for every card: theme colors, and a colored heading only when the
// notice is a warning (amber) or needs a check now (red).
const COLORS = {
  bg: 'var(--surface-primary, #ffffff)',
  borderStrong: 'var(--border-strong, #bfd2e2)',
  text: 'var(--tf-body, #111827)',
  muted: 'var(--tf-muted, #334155)',
  faint: 'var(--tf-faint, #475569)',
  ink: 'var(--tf-ocean, #065a8c)',
  amber: 'var(--tfx-amber, #78350f)',
  red: 'var(--tfx-red, #991b1b)',
};
const VISIT_TONE = { visit_cancelled: COLORS.red };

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
  const refreshedCards = new Map(notifications.filter((n) => WIN_TYPES.has(n.type) || PHOTO_TYPES.has(n.type) || VISIT_TYPES.has(n.type)).map((n) => [n.id, n]));
  const gone = prev.filter((n) => !listed.has(n.id) && !replyStates.has(n.id));
  gone.forEach((n) => { seenIds.delete(n.id); seenAt.delete(n.id); });
  let refreshed = false;
  const kept = prev.filter((n) => !gone.includes(n)).map((n) => {
    const latest = refreshedCards.get(n.id);
    if (!latest || (latest.type === n.type && latest.created_at === n.created_at && JSON.stringify(latest.payload) === JSON.stringify(n.payload))) return n;
    refreshed = true;
    return { ...n, ...latest };
  });
  return gone.length === 0 && fresh.length === 0 && !refreshed ? prev : [...kept, ...fresh];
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

export default function TechNoticeFeed({ onStormReview, inlineScheduleChanges = false, placement = 'page', navigationBusy = false, techLine = null, request = null, onReplySending = null, resolveTrackingActions, onTrackingNoticesChange }) {
  const elsewhere = placement === 'elsewhere';
  const [active, setActive] = useState([]);
  const seenIds = useRef(new Set());
  // When the tech first saw each card (id → ms). A card with no entry has not
  // been seen and its auto-dismiss clock has not started.
  const seenAt = useRef(new Map());
  const [seenTick, setSeenTick] = useState(0);
  // Text cards whose Reply is open or sending (TextCardActions), id -> { open, sending }: kept on screen past the
  // card cap below. A send in flight also holds the page's navigation (onReplySending -> Today's navigationBusy),
  // like the visit's own text, so opening a stop or another section cannot unmount the compose box mid-send.
  const [replyStates, setReplyStates] = useState(() => new Map());
  const setReplyState = useCallback((id, state) => {
    setReplyStates((prev) => {
      const cur = prev.get(id);
      const active = state.open || state.sending;
      if (!active && !cur) return prev;
      if (cur && active && cur.open === state.open && cur.sending === state.sending) return prev;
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

  // One read on mount. After that the shared hook reads every POLL_MS only while
  // the page is visible and online, and once at once when the tech comes back
  // (tab shown, window focused, app resumed). A hidden tab or a phone in a
  // pocket makes no reads.
  useEffect(() => { poll(); }, [poll]);
  useVisiblePageRefresh(poll, { intervalMs: POLL_MS });

  // Storm cards are capped so a burst of alerts can never bury the home
  // screen: one card per stop (newest wins when the sweep re-alerts), at
  // most MAX_STORM_CARDS on screen, the rest summarized in one line.
  const { cards, hiddenStormCount, hiddenVisitCount, waitingCount } = useMemo(() => {
    const stormByJob = new Map();
    const otherCards = [];
    const visitCards = [];
    const inline = inlineScheduleChanges && active.some((n) => VISIT_TYPES.has(n.type));
    for (const n of active) {
      // Shown in the page instead (TechScheduleChanges), not floated here.
      if (inline && (VISIT_TYPES.has(n.type) || WIN_TYPES.has(n.type))) continue;
      if (KEPT_TYPES.has(n.type)) { visitCards.push(n); continue; }
      if (!TIMED_RENDERED_TYPES.has(n.type)) { otherCards.push(n); continue; }
      const jobKey = timedNoticeKey(n);
      const prev = stormByJob.get(jobKey);
      if (!prev || new Date(n.created_at || 0) > new Date(prev.created_at || 0)) {
        stormByJob.set(jobKey, n);
      }
    }
    const stormAlerts = [...stormByJob.values()].sort(
      (a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0),
    );
    // Away from Today nothing renders; every card is counted for the
    // "notices on Today" line and left unread.
    if (elsewhere) {
      return {
        cards: [],
        hiddenStormCount: 0, hiddenVisitCount: 0,
        waitingCount: visitCards.length + stormAlerts.length,
      };
    }
    const shownStorms = stormAlerts.slice(0, MAX_STORM_CARDS);
    // Tracking cards (follow_through_tracking) rank ahead of routine kept
    // cards inside the cap — stage 2 first, then stage 1 — so two newer
    // routine visit/text cards can never push a stage-2 "needs an arrival
    // check" card into the hidden-count summary. Recency alone was the only
    // sort before this, and both buckets share MAX_VISIT_CARDS (codex P1).
    const trackingTier = (n) => (n.type === 'follow_through_tracking' ? (n.payload?.stage === 2 ? 2 : 1) : WIN_TYPES.has(n.type) ? -1 : 0);
    const visitsRanked = visitCards.sort((a, b) => trackingTier(b) - trackingTier(a)
      || new Date(b.created_at || 0) - new Date(a.created_at || 0));
    // Only one milestone at a time, even when every pending notice is a win.
    const shownVisits = visitsRanked.slice(0, WIN_TYPES.has(visitsRanked[0]?.type) ? 1 : MAX_VISIT_CARDS);
    // A text card with an open Reply stays on screen beside the capped cards:
    // newer cards must not unmount its compose box and lose the draft or a
    // send in flight (pre-push audit P1).
    const replying = visitsRanked.slice(shownVisits.length).filter((n) => replyStates.has(n.id));
    // Order: storm warnings (on a timer that marks them read), then the
    // persistent visit cards — nothing that can expire unseen ever sits below
    // something that waits for a tap.
    return {
      cards: [...otherCards, ...shownStorms, ...shownVisits, ...replying],
      hiddenStormCount: stormAlerts.length - shownStorms.length,
      hiddenVisitCount: visitsRanked.length - shownVisits.length - replying.length,
      waitingCount: 0,
    };
  }, [active, inlineScheduleChanges, elsewhere, replyStates]);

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

  // "Got it" on a visit card: optimistic, but a dismiss the network lost
  // must not hide the card for the rest of the session — the server still
  // lists it, so forgetting the id lets the next poll bring it back.
  const dismissVisitCard = useCallback((id) => {
    setActive((prev) => prev.filter((n) => n.id !== id));
    apiPost(`/api/tech/notifications/${id}/dismiss`).catch(() => { seenIds.current.delete(id); });
  }, []);

  useTrackingNoticesSync({ active, dismiss: dismissVisitCard, loaded: feedLoaded, error: feedError, refresh: poll, onChange: onTrackingNoticesChange });

  // Only types with a card render (and wait to be seen); the rest ride the timer above.
  const shownCards = cards.filter((n) => TIMED_RENDERED_TYPES.has(n.type) || KEPT_TYPES.has(n.type));
  const showStack = shownCards.length > 0 || hiddenVisitCount > 0 || hiddenStormCount > 0;
  if (!showStack && waitingCount === 0) return null;

  return (
    <>
    {elsewhere && waitingCount > 0 && <NoticesOnToday count={waitingCount} busy={navigationBusy} />}
    {showStack && <div data-testid="notice-stack" data-placement="page" style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 12 }}>
      {shownCards.map((n) => (
        <SeenOnScreen key={n.id} id={n.id} onSeen={markSeen}>
          {VISIT_TYPES.has(n.type) && (
            <VisitCard n={n} onDismiss={() => dismissVisitCard(n.id)} />
          )}
          {TEXT_TYPES.has(n.type) && (
            <TextCard n={n} onDismiss={() => dismissVisitCard(n.id)} techLine={techLine} request={request} onReplyState={setReplyState} />
          )}
          {TRACKING_TYPES.has(n.type) && (
            <TrackingCard n={n} onDismiss={() => dismissVisitCard(n.id)} resolveActions={resolveTrackingActions} />
          )}
          {WIN_TYPES.has(n.type) && <WinCard n={n} busy={navigationBusy || replyStates.size > 0} onDismiss={() => dismissVisitCard(n.id)} />}
          {NUDGE_TYPES.has(n.type) && (
            <OpenVisitsCard n={n} onDismiss={() => dismissVisitCard(n.id)} />
          )}
          {PHOTO_TYPES.has(n.type) && (
            <PhotoCard n={n} onDismiss={() => dismissVisitCard(n.id)} />
          )}
          {WATERING_NOTE_TYPES.has(n.type) && (
            <WateringNoteCard n={n} onDismiss={() => dismissVisitCard(n.id)} />
          )}
          {n.type === 'storm_watch_alert' && (
            <StormCard
              n={n}
              onReview={() => {
                onStormReview?.(n.payload || {});
                removeCard(n.id, { silent: true });
              }}
              onDismiss={() => removeCard(n.id)}
            />
          )}
          {n.type === 'weather_safety_advisory' && (
            <WeatherAdvisoryCard
              n={n}
              onDismiss={() => removeCard(n.id)}
            />
          )}
        </SeenOnScreen>
      ))}
      {hiddenVisitCount > 0 && (
        <div style={{ ...CARD_STYLE, padding: 10 }} data-testid="visit-notice-more">
          <div style={{ fontSize: 14, color: COLORS.muted }}>
            {hiddenVisitCount} more {hiddenVisitCount === 1 ? 'notice' : 'notices'}. They show as you clear these.
          </div>
        </div>
      )}
      {hiddenStormCount > 0 && (
        <div style={{ ...CARD_STYLE, padding: 10 }}>
          <div style={{ fontSize: 14, color: COLORS.muted }}>
            {hiddenStormCount} more storm watch{hiddenStormCount === 1 ? '' : 'es'}. They show as you clear these.
          </div>
        </div>
      )}
    </div>}
    </>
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
        border: '1px solid var(--tf-line, #d7e4ef)', borderRadius: 14, background: COLORS.bg, color: COLORS.text,
        fontFamily: "'Roboto', system-ui, sans-serif", fontSize: 14, fontWeight: 500, textDecoration: 'none',
        opacity: busy ? 0.5 : 1,
      }}
    >
      {count} {count === 1 ? 'notice' : 'notices'} on Today
    </Link>
  );
}

// Storm-watch nudge: weather crossing the threshold for an upcoming
// stop. Review opens the Quick Move sheet pre-loaded for that job (via
// onStormReview from TechHomePage); the tech still makes the call.
function StormCard({ n, onReview, onDismiss }) {
  const p = n.payload || {};
  return (
    <div style={CARD_STYLE}>
      <div style={headStyle(COLORS.amber)}>Storm watch</div>
      <div style={{ fontSize: 15, fontWeight: 500, color: COLORS.text, marginBottom: 12 }}>
        {n.message || `Storms approaching an upcoming stop${p.city ? ` in ${p.city}` : ''}.`}
      </div>
      <div style={{ display: 'flex', gap: 8 }}>
        <button onClick={onReview} style={btnPrimary}>Review options</button>
        <button onClick={onDismiss} style={btnSecondary}>Keep this stop</button>
      </div>
    </div>
  );
}

// Alert-only heat / wind safety advisory (owner 2026-11-26): informational only,
// timed auto-dismiss once seen, and NEVER offers a rain-out reschedule action.
function WeatherAdvisoryCard({ n, onDismiss }) {
  const p = n.payload || {};
  return (
    <div style={CARD_STYLE} data-testid="weather-advisory-notice">
      <div style={headStyle(COLORS.amber)}>Weather safety advisory</div>
      <div style={{ fontSize: 15, fontWeight: 500, color: COLORS.text, marginBottom: 12 }}>
        {n.message || `Heat or wind safety advisory near an upcoming stop${p.city ? ` in ${p.city}` : ''}.`}
      </div>
      <button onClick={onDismiss} style={{ ...btnSecondary, width: '100%' }}>Got it</button>
    </div>
  );
}

// Where a visit that left this route is now (a card the server could not
// name a holder on says only that the visit is on another route).
function visitNowLine(p) {
  if (p.ended) return `Now ${p.ended}`;
  if (p.now_with) return `Now with ${p.now_with}`;
  return p.now_elsewhere ? 'Now on another route' : 'Now unassigned';
}

// A schedule change on the tech's own route (tech-visit-notifications.js).
// Headline + who + the details the server composed; "Got it" dismisses.
function VisitCard({ n, onDismiss }) {
  const p = n.payload || {};
  const lines = [];
  if (n.type === 'visit_rescheduled') {
    if (p.service_type) lines.push(p.service_type);
    if (p.address) lines.push(p.address);
    if (p.previous_when) lines.push({ text: `Was ${p.previous_when}`, struck: true });
    if (p.when) lines.push(`Now ${p.when}`);
  } else {
    lines.push([p.service_type, p.when].filter(Boolean).join(' · '));
    if (n.type === 'visit_assigned' && p.address) lines.push(p.address);
    // `ended`: the visit finished (cancelled / completed …) before this card landed — name that, not a holder.
    if (n.type === 'visit_unassigned') lines.push(visitNowLine(p));
  }
  // The server reads the card against its visit as it is now
  // (tech-visit-notifications.js refreshVisitCards): how a new visit came in,
  // or the last mover of a visit that changed after the card was written.
  if (p.actor_line) lines.push(p.actor_line);
  else if (p.actor) {
    const verb = { visit_assigned: 'Assigned', visit_unassigned: 'Reassigned', visit_rescheduled: 'Moved', visit_cancelled: 'Cancelled' }[n.type];
    lines.push(`${p.changed_again ? 'Changed again' : verb} ${p.actor}`);
  }
  return (
    <div style={CARD_STYLE} data-testid="visit-notice">
      <div style={headStyle(VISIT_TONE[n.type] || COLORS.ink)}>
        {p.headline || 'Schedule change'}
      </div>
      <div style={{ fontSize: 16, fontWeight: 500, color: COLORS.text, marginBottom: 4 }}>
        {p.customer_name || 'Customer'}
      </div>
      <div style={{ fontSize: 14, color: COLORS.muted, marginBottom: 12, lineHeight: 1.4 }}>
        {lines.filter(Boolean).map((line, i) => (
          typeof line === 'string'
            ? <div key={i}>{line}</div>
            : <div key={i} style={{ textDecoration: 'line-through', color: COLORS.faint }}>{line.text}</div>
        ))}
      </div>
      <button onClick={onDismiss} style={{ ...btnSecondary, width: '100%' }}>Got it</button>
    </div>
  );
}

// A customer's visit-prep photo submission (visit-prep-tech-alert.js). No customer name/address/note here — that
// same lock-screen discipline extends to the card, not just the push. The
// visit is usually days out and the tech app only opens today's route, so
// the card names the visit's DATE instead of a tap-through that would dead-
// end (Codex #5303 r1 P1); the photos are in that stop's Visit Brief.

function PhotoCard({ n, onDismiss }) {
  const visitDate = formatETDateOnly(n.payload?.scheduled_date, { weekday: 'short', month: 'short', day: 'numeric' }) || null;
  return (
    <div style={CARD_STYLE} data-testid="photo-notice">
      <div style={headStyle(COLORS.ink)}>Photos from a customer</div>
      <div style={{ fontSize: 15, fontWeight: 500, color: COLORS.text, marginBottom: visitDate ? 4 : 12 }}>
        {n.message || 'A customer sent photos for a visit on your route'}
      </div>
      {visitDate && (
        <div style={{ fontSize: 14, color: COLORS.muted, marginBottom: 12 }}>
          Visit on {visitDate}. The photos are in that stop&apos;s Visit Brief.
        </div>
      )}
      <button onClick={onDismiss} style={{ ...btnSecondary, width: '100%' }}>Got it</button>
    </div>
  );
}

// A text on the tech's own Twilio line (tech-line.js), or a customer's text to
// the office relayed to the visit's tech (visit-tech-relay.js). The office
// sees the same thread in /admin/communications; this card is the tech's copy,
// kept until "Got it" like a visit card.
function TextCard({ n, onDismiss, techLine = null, request = null, onReplyState = null }) {
  const p = n.payload || {};
  const media = Number(p.media_count || 0);
  return (
    <div style={CARD_STYLE} data-testid="tech-line-text">
      <div style={headStyle(COLORS.ink)}>
        {p.headline || 'Text on your line'}
      </div>
      <div style={{ fontSize: 16, fontWeight: 500, color: COLORS.text, marginBottom: 4 }}>
        {p.customer_name || (p.reply_target === 'onsite' ? 'On-site contact' : (p.from || 'Unknown sender'))}
      </div>
      <div style={{ fontSize: 14, color: COLORS.text, marginBottom: 12, lineHeight: 1.4, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
        {p.body || (media > 0 ? `${media} photo${media === 1 ? '' : 's'}` : '(empty message)')}
      </div>
      <TextCardActions n={n} onDismiss={onDismiss} techLine={techLine} request={request} onReplyState={onReplyState} />
    </div>
  );
}

// Reply opens the visit's compose box: POST /api/tech/line/sms texts the
// customer of `reply_visit_id` from the tech's own line. The server names that
// visit only for the tech's own visit when the phone on file is the one that
// texted, so a tech without a line, or a card without the visit, gets no
// Reply; the send names this card (replyToNoticeId), and the server refuses it
// if the phone on file has changed since. While the compose is open or
// sending, the feed keeps the card on screen; a send in flight holds the
// page's navigation and "Got it".
function TextCardActions({ n, onDismiss, techLine, request, onReplyState }) {
  const visitId = n.payload?.reply_visit_id;
  const canReply = Boolean(visitId && techLine?.line && request);
  const [replyOpen, setReplyOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const open = canReply && replyOpen;
  const pending = canReply && sending;
  useEffect(() => {
    onReplyState?.(n.id, { open, sending: pending });
  }, [n.id, open, pending, onReplyState]);
  useEffect(() => () => onReplyState?.(n.id, { open: false, sending: false }), [n.id, onReplyState]);
  return (
    <>
      {canReply && replyOpen && (
        <div style={{ marginBottom: 12 }}>
          <LineTextCompose
            line={techLine.line}
            heading={n.payload?.reply_target === 'onsite' ? `Reply to ${n.payload.customer_name || 'on-site contact'} from your line ${techLine.line.formatted}` : undefined}
            onSend={(body) => request('/tech/line/sms', { method: 'POST', body: JSON.stringify({ scheduledServiceId: visitId, body, replyToNoticeId: n.id }) })}
            onClose={() => setReplyOpen(false)}
            onBusyChange={setSending}
          />
        </div>
      )}
      <div style={{ display: 'flex', gap: 8 }}>
        {canReply && !replyOpen && <button onClick={() => setReplyOpen(true)} style={btnPrimary}>Reply</button>}
        <button onClick={onDismiss} disabled={sending} style={{ ...btnSecondary, flex: 1, opacity: sending ? 0.6 : 1 }}>Got it</button>
      </div>
    </>
  );
}

// Inline missed-time form for auto clock-out cards (GATE_TRUCK_CLOCK_OUT):
// posts to POST /api/tech/timetracking/report-missed-time so post-stop work
// (fueling, supplies, notes) creates a logged audit row + admin review bell.
const makeMissedSubmissionId = () => `mt-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

function MissedTimeReportControl({ workDate }) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState('');
  const [minutes, setMinutes] = useState('');
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [errMsg, setErrMsg] = useState('');
  const submissionIdRef = useRef(makeMissedSubmissionId());

  if (sent) {
    return (
      <div data-testid="missed-time-sent" style={{ fontSize: 14, color: COLORS.text, marginBottom: 10 }}>
        Missed time sent to the office for payroll review.
      </div>
    );
  }
  if (!open) {
    return (
      <button type="button" onClick={() => { setOpen(true); setErrMsg(''); }} style={{ ...btnPrimary, width: '100%', marginBottom: 8 }}>
        Report missed time
      </button>
    );
  }

  const handleSubmit = async (e) => {
    e.preventDefault();
    const trimmed = note.trim();
    if (trimmed.length < 3) {
      setErrMsg('Add a short note describing the extra work (at least 3 characters).');
      return;
    }
    setSending(true);
    setErrMsg('');
    try {
      const payload = { note: trimmed, submissionId: submissionIdRef.current };
      if (workDate) payload.workDate = workDate;
      if (minutes.trim()) payload.minutes = Number(minutes.trim());
      await apiPost('/api/tech/timetracking/report-missed-time', payload);
      setSent(true);
      setOpen(false);
    } catch {
      setErrMsg('Could not send right now — please try again or let the office know.');
    } finally {
      setSending(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} data-testid="missed-time-form" style={{ marginBottom: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
      <input
        type="number"
        min="1"
        max="480"
        inputMode="numeric"
        placeholder="Extra minutes (optional)"
        value={minutes}
        onChange={(e) => { setMinutes(e.target.value); submissionIdRef.current = makeMissedSubmissionId(); }}
        style={fieldStyle}
      />
      <textarea
        rows={2}
        maxLength={300}
        placeholder="What did you work on after your last stop? (e.g., fueled truck, supply run)"
        value={note}
        onChange={(e) => { setNote(e.target.value); submissionIdRef.current = makeMissedSubmissionId(); }}
        style={{ ...fieldStyle, resize: 'vertical' }}
      />
      {errMsg && <div style={{ fontSize: 14, color: COLORS.red }}>{errMsg}</div>}
      <div style={{ display: 'flex', gap: 8 }}>
        <button type="submit" disabled={sending} style={{ ...btnPrimary, opacity: sending ? 0.6 : 1 }}>
          {sending ? 'Sending…' : 'Send to office'}
        </button>
        <button type="button" disabled={sending} onClick={() => setOpen(false)} style={btnSecondary}>Cancel</button>
      </div>
    </form>
  );
}


function WinCard({ n, busy, onDismiss }) {
  const { headline, scoreboard } = n.payload || {};
  return (
    <article aria-label={headline} style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap',
      padding: 14, borderRadius: 14, background: 'var(--waves-gold-ink, var(--brand))', color: 'white' }}>
      <div style={{ flex: '1 1 270px', minWidth: 0 }}>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
          <svg aria-hidden="true" viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="var(--waves-gold, gold)" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
            <path d="M6 3h12v5a6 6 0 0 1-12 0zM6 5H2v1a6 6 0 0 0 5 6m11-7h4v1a6 6 0 0 1-5 6M12 14v5m-5 2h10m-8 0 1-2h4l1 2"/>
          </svg>
          <strong style={{ fontSize: 17, lineHeight: 1.25, overflowWrap: 'anywhere' }}>{headline}</strong>
        </div>
        <p style={{ fontSize: 15, lineHeight: 1.4, margin: '6px 0 0' }}>{n.message}</p>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', marginLeft: 'auto', flexWrap: 'wrap', gap: 10 }}>
        {scoreboard && !busy && <Link to="/admin/timetracking?tab=scoreboard" style={{ background: 'var(--waves-gold, gold)', color: 'var(--waves-gold-ink, var(--brand))',
          padding: '0 12px', borderRadius: 9, display: 'flex', alignItems: 'center', minHeight: 46, fontWeight: 700, fontSize: 15 }}>View scoreboard</Link>}
        <button type="button" onClick={onDismiss} style={{ minHeight: 46, padding: '0 14px', fontSize: 15, fontWeight: 700,
          color: scoreboard ? 'white' : 'var(--waves-gold-ink, var(--brand))', background: scoreboard ? 'transparent' : 'var(--waves-gold, gold)',
          border: '1px solid ' + (scoreboard ? 'currentColor' : 'var(--waves-gold, gold)'), borderRadius: 9 }}>Got it</button>
      </div>
    </article>
  );
}

// The 7 PM reminder that visits from today are still open
// (tech-open-visit-nudge.js). The server composes `message`: a count line,
// then one line per stop. Kept until "Got it" like a visit card.
// "Got it" under "You are not clocked in" reads as a clock-in, so the clock cards say Close.
const CLOCK_TYPES = new Set(['tech_clock_notice', 'tech_clock_out_reminder']);

function OpenVisitsCard({ n, onDismiss }) {
  const p = n.payload || {};
  const clockCard = CLOCK_TYPES.has(n.type);
  return (
    <div style={CARD_STYLE} data-testid="tech-open-visits">
      <div style={headStyle(n.type === 'series_handover' ? COLORS.ink : COLORS.amber)}>
        {p.headline || 'Visits from today still open'}
      </div>
      <div style={{ fontSize: 14, color: COLORS.text, marginBottom: 12, lineHeight: 1.4, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
        {/* The open-visits text starts with its own headline, for the phone banner. */}
        {(n.message || '').replace(`${p.headline}.\n`, '')}
      </div>
      {n.type === 'tech_auto_clock_out' && Boolean(p.work_date) && <MissedTimeReportControl workDate={p.work_date} />}
      <div style={{ display: 'flex', gap: 8 }}>
        {/* The clock itself is on Today only; this card also shows above Schedule. */}
        {clockCard && window.location.pathname !== '/admin/today' && (
          <Link to="/admin/today" style={{ ...btnPrimary, display: 'flex', alignItems: 'center', justifyContent: 'center', textDecoration: 'none' }}>Open time clock</Link>
        )}
        <button onClick={onDismiss} style={btnSecondary}>{clockCard ? 'Close' : 'Got it'}</button>
      </div>
    </div>
  );
}

// A lawn visit whose watering text could not go out because two products
// clash (lawn-watering-sms.js). The server composes `message`; the tech waters
// the product in on site before leaving. Kept until "Got it".
function WateringNoteCard({ n, onDismiss }) {
  const p = n.payload || {};
  return (
    <div style={CARD_STYLE} data-testid="lawn-watering-tech-note">
      <div style={headStyle(COLORS.amber)}>
        {p.headline || 'Water this in before you leave'}
      </div>
      {p.customer_name && (
        <div style={{ fontSize: 16, fontWeight: 500, color: COLORS.text, marginBottom: 4 }}>{p.customer_name}</div>
      )}
      <div style={{ fontSize: 14, color: COLORS.text, marginBottom: 12, lineHeight: 1.4, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
        {n.message}
      </div>
      <button onClick={onDismiss} style={{ ...btnSecondary, width: '100%' }}>Got it</button>
    </div>
  );
}

const TRACKING_ACTION_TILE = { flex: '0 0 132px', minHeight: 44, whiteSpace: 'nowrap' };
function TrackingCardActions({ actions }) {
  if (!actions) return null;
  const buttons = [
    actions.onQuickMove && { label: 'Quick Move', onClick: actions.onQuickMove, style: btnPrimary },
    actions.onMessage && { label: 'Message', onClick: actions.onMessage, style: btnPrimary },
    actions.onEnRoute && { label: 'En Route', onClick: actions.onEnRoute, style: btnPrimary },
    actions.onOpenStop && { label: 'Open stop', onClick: actions.onOpenStop, style: btnPrimary },
  ].filter(Boolean);
  if (!buttons.length) return null;
  return (
    <div data-testid="tracking-notice-actions" className="u-scroll-strip" style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
      {buttons.map((b) => <button key={b.label} type="button" onClick={b.onClick} style={{ ...b.style, ...TRACKING_ACTION_TILE }}>{b.label}</button>)}
    </div>
  );
}
// Missing-departure/arrival warning on this tech's visit (no-show-detector.js); actions hide on stale cards.
function TrackingCard({ n, onDismiss, resolveActions = null }) {
  const actions = resolveActions ? resolveActions(n) : null;
  const p = n.payload || {};
  const stage = p.stage;
  const subline = [p.service_type, p.when].filter(Boolean).join(' · ');
  return (
    <div style={stage === 2 ? { ...CARD_STYLE, background: 'var(--tfx-red-bg, #fee2e2)' } : CARD_STYLE} data-testid="tracking-notice">
      <div style={headStyle(stage === 2 ? COLORS.red : COLORS.amber)}>
        {stage === 2 ? 'No arrival marked' : 'Window ending soon'}
      </div>
      {/* Same customer_name/when shape a VisitCard reads — identifies which
          stop this is about (codex P1: a tech with more than one open stop
          can't tell from the bare stage message alone). */}
      <div style={{ fontSize: 16, fontWeight: 500, color: COLORS.text, marginBottom: 4 }}>
        {p.customer_full_name || p.customer_name || 'Customer'}
      </div>
      {subline && (
        <div style={{ fontSize: 14, color: COLORS.muted, marginBottom: 8 }}>{subline}</div>
      )}
      <div style={{ fontSize: 14, color: COLORS.text, marginBottom: 12, lineHeight: 1.4 }}>
        {n.message}
      </div>
      <TrackingCardActions actions={actions} />
      <button type="button" onClick={onDismiss} style={{ ...btnSecondary, width: '100%', minHeight: 44 }}>Got it</button>
    </div>
  );
}

// 16px keeps an iPhone from zooming into the box.
const fieldStyle = { minHeight: 48, boxSizing: 'border-box', padding: '10px 12px', borderRadius: 10, border: `1px solid ${COLORS.borderStrong}`, background: COLORS.bg, color: COLORS.text, fontSize: 16, fontFamily: 'inherit' };
const CARD_STYLE = { background: COLORS.bg, border: '1px solid var(--tf-line, #d7e4ef)', borderRadius: 14, padding: 14, fontFamily: "'Roboto', system-ui, sans-serif" };
const headStyle = (tone) => ({ fontSize: 14, fontWeight: 600, color: tone, marginBottom: 4 });

// Both share flex 1 1 0 so a pair splits its row evenly.
const btnPrimary = {
  flex: '1 1 0', boxSizing: 'border-box', minHeight: 48, padding: '10px 12px', borderRadius: 10, border: '1px solid var(--tf-gold-border, #e0bd00)',
  background: 'var(--tf-gold, #ffd700)', color: 'var(--tf-gold-ink, #04395e)', fontWeight: 700, fontSize: 14, cursor: 'pointer',
};

const btnSecondary = {
  flex: '1 1 0', boxSizing: 'border-box', minHeight: 48, padding: '10px 12px', borderRadius: 10, border: 0,
  background: 'transparent', color: COLORS.ink, fontWeight: 600, fontSize: 14, cursor: 'pointer',
};
