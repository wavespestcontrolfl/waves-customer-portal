import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState } from 'react';
import { usePortalRefresh } from '../../hooks/usePortalRead';
import { COLORS } from '../../theme-brand';

const buttonStyle = { minHeight: 48, padding: '8px 14px', borderRadius: 10, border: `1px solid ${COLORS.glassNavy}`, background: 'transparent', color: COLORS.glassNavy, font: 'inherit', fontSize: 14, cursor: 'pointer' };
const noticeStyle = { display: 'flex', gap: 12, justifyContent: 'space-between', alignItems: 'center', padding: '10px 14px', borderRadius: 12, marginBottom: 16, color: COLORS.glassNavy };
const hiddenButton = { className: 'sr-only focus:not-sr-only' };
const noticeBox = { 'data-glass': 'soft', style: noticeStyle };
const PRESENTATIONS = {
  quiet: { container: {}, status: { className: 'sr-only' }, button: hiddenButton },
  notice: { container: noticeBox, status: { style: { fontSize: 14 } }, button: { 'data-glass-accent': '' } },
  // No signal. Refresh is hidden, not unmounted: a keyboard user on it keeps their place.
  offline: { container: noticeBox, status: { style: { fontSize: 16, lineHeight: 1.5 } }, button: hiddenButton },
};

const savedTime = (updatedAt) => new Date(updatedAt).toLocaleString('en-US', {
  timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
});

// The offline cards on screen, so the one notice above them can say when they were saved.
const SavedCardsContext = createContext(null);

// No signal is said once, for every card. The oldest saved time, so no card reads as newer than it is.
// A tab with no saved card (Billing, Plan) keeps what it last drew, with no time to give.
function offlineNotice(cards) {
  const times = cards.map((card) => card.updatedAt).filter(Boolean);
  let saved = cards.length ? '' : ' This page may be out of date.';
  if (times.length) saved = ` Showing what we saved ${savedTime(Math.min(...times))}.`;
  return `No signal.${saved} You can change things once you’re back online.`;
}

function refreshMessage(portal, pullRefreshing, pull, cards) {
  if (!portal.online) return offlineNotice(cards);
  if (pullRefreshing || portal.refreshing) return 'Refreshing…';
  if (pull >= 80) return 'Release to refresh';
  if (pull > 0) return 'Pull down to refresh';
  return '';
}

export function PortalRefreshArea({ children, available = true, onlineContent }) {
  const portal = usePortalRefresh();
  const start = useRef(null);
  const [pull, setPull] = useState(0);
  const [pullRefreshing, setPullRefreshing] = useState(false);
  const [savedCards, setSavedCards] = useState([]);
  const addCard = useCallback((card) => {
    setSavedCards((cards) => [...cards, card]);
    return () => setSavedCards((cards) => cards.filter((other) => other !== card));
  }, []);
  const active = portal?.enabled && available;
  const offline = !portal?.online;
  const pulling = pull > 0 || pullRefreshing;
  const refreshUnavailable = offline || portal.refreshing;
  const presentation = offline ? PRESENTATIONS.offline : PRESENTATIONS[pulling ? 'notice' : 'quiet'];
  const reset = () => { start.current = null; setPull(0); };
  const onTouchStart = (event) => {
    if (!active || portal.refreshing || !portal.online || event.touches.length !== 1) return;
    if ((document.scrollingElement?.scrollTop || 0) > 0) return;
    if (event.target.closest('button, a, input, textarea, select, [role="dialog"]')) return;
    // An inner scroller keeps its own gesture even at the top of the document.
    for (let el = event.target; el && el !== event.currentTarget; el = el.parentElement) {
      if (el.scrollHeight > el.clientHeight && /auto|scroll/.test(getComputedStyle(el).overflowY)) return;
    }
    start.current = { x: event.touches[0].clientX, y: event.touches[0].clientY };
  };
  const onTouchMove = (event) => {
    if (!start.current) return;
    if (event.touches.length !== 1) { reset(); return; }
    const dx = Math.abs(event.touches[0].clientX - start.current.x);
    const dy = event.touches[0].clientY - start.current.y;
    if (dx > 30 || dy < 0) { reset(); return; }
    setPull(Math.min(110, dy));
  };
  const refreshManually = async () => {
    if (refreshUnavailable) return;
    setPullRefreshing(true);
    try { await portal.refresh({ preserveVerified: false }); }
    finally { setPullRefreshing(false); }
  };
  const onTouchEnd = () => {
    if (pull >= 80) void refreshManually();
    reset();
  };
  return <div onTouchStart={onTouchStart} onTouchMove={onTouchMove} onTouchEnd={onTouchEnd} onTouchCancel={reset}>
    {active && <div {...presentation.container}>
      <span role="status" {...presentation.status}>
        {refreshMessage(portal, pullRefreshing, pull, savedCards)}
      </span>
      <button
        type="button"
        {...presentation.button}
        style={{ ...buttonStyle, ...(refreshUnavailable ? { opacity: 0.55 } : {}) }}
        onClick={() => { void refreshManually(); }}
        aria-disabled={refreshUnavailable || undefined}
      >
        {portal.refreshing ? 'Refreshing…' : 'Refresh'}
      </button>
    </div>}
    {(!portal?.enabled || portal.online) && onlineContent}
    <SavedCardsContext.Provider value={addCard}>{children}</SavedCardsContext.Provider>
  </div>;
}

// A saved card with no signal. The notice above it says when it was saved, so the card does not.
// pageTitle: the card's title is the page's own, so it keeps the page title size.
export function OfflineCard({ title, read, children, pageTitle = false, titleAs: Heading = 'h2' }) {
  const addCard = useContext(SavedCardsContext);
  const { updatedAt } = read;
  // Before paint, so the notice is never read out without its time first.
  useLayoutEffect(() => addCard?.({ updatedAt }), [addCard, updatedAt]);
  return <section data-glass="card" style={{ padding: 20, marginBottom: 16, borderRadius: 14, color: COLORS.glassNavy }}>
    <Heading style={{ ...(!pageTitle && { '--gt-h1-size': '20px', '--gt-h2-size': '20px', fontSize: 20 }), margin: '0 0 12px' }}>{title}</Heading>
    {children}
  </section>;
}

// offlineTitle: the plain title it takes with no signal.
export function SavedPortalRead({ title, offlineTitle = title, read, children, titleAs: Heading = 'h2' }) {
  if (read.offline) return <OfflineCard title={offlineTitle} titleAs={Heading} pageTitle={Heading === 'h1'} read={read}>{children}</OfflineCard>;
  const updated = read.updatedAt ? savedTime(read.updatedAt) : null;
  return <section data-glass="card" style={{ padding: 20, marginBottom: 16, borderRadius: 14, color: COLORS.glassNavy }}>
    <Heading style={{ fontSize: 20, margin: '0 0 12px' }}>{title}</Heading>
    {read.error && <p role="status" style={{ fontSize: 16, lineHeight: 1.5 }}>Couldn’t refresh these details. Showing the last loaded information.</p>}
    <p role="status" style={{ fontSize: 16, lineHeight: 1.5, margin: '0 0 12px' }}>
      {updated ? `Saved ${updated} ET. These details may have changed.` : 'These details have not been loaded in this session.'}
    </p>
    {children}
    <p style={{ fontSize: 14, lineHeight: 1.5 }}>Reconnect to update details, make changes, or open full report files.</p>
    <button type="button" data-glass-accent="" style={buttonStyle} disabled={read.pending} onClick={() => { void read.refresh(); }}>{read.pending ? 'Updating…' : 'Try again'}</button>
  </section>;
}
