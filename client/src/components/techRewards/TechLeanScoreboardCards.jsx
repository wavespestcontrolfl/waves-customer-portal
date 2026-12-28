// admin-ui-standard: v1
import { Star } from 'lucide-react';
import { Link } from 'react-router-dom';

const MINI_RADIUS = 22;
const MINI_CIRC = 2 * Math.PI * MINI_RADIUS;

function MiniRing({ label, ring, strokeClass, note }) {
  const pct = ring?.pct == null ? 0 : Math.max(0, Math.min(100, ring.pct));
  const countText = ring?.target > 0 ? `${ring.done}/${ring.target}` : '—';
  const aria = `${label} ring: ${ring?.target > 0 ? `${ring.done} of ${ring.target} (${pct}%)` : (ring?.status || 'ready')}`;
  return <div className="flex flex-col items-center gap-1 text-center waves-ring-ink">
    <svg width="60" height="60" viewBox="0 0 60 60" role="img" aria-label={aria}>
      <circle cx="30" cy="30" r={MINI_RADIUS} fill="none" className="waves-ring-track" strokeWidth="6" />
      {ring?.pct != null && <circle cx="30" cy="30" r={MINI_RADIUS} fill="none" className={strokeClass} strokeWidth="6" strokeLinecap="round" strokeDasharray={MINI_CIRC} strokeDashoffset={MINI_CIRC * (1 - pct / 100)} transform="rotate(-90 30 30)" />}
      <text x="30" y="34" textAnchor="middle" fill="currentColor" className="text-14 font-semibold">{countText}</text>
    </svg>
    <span className="text-14 font-medium text-ink-primary">{label}</span>
    {note && <span className="text-ui-caption text-ink-secondary">{note}</span>}
  </div>;
}

function clockLabel(dailyRings) {
  if (dailyRings.pausedAtClockOut) return 'Paused at clock-out';
  if (dailyRings.clockStatus === 'off_duty') return 'Off shift';
  return dailyRings.perfectDay ? 'Perfect day' : 'On shift';
}

function ThreeRingsRow({ dailyRings }) {
  const cancelNote = dailyRings.route?.cancelledExemptCount > 0 ? `${dailyRings.route.cancelledExemptCount} cancel exempt` : null;
  return <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 10 }}>
    <MiniRing label="Route" ring={dailyRings.route} strokeClass="waves-ring-ocean" note={cancelNote} />
    <MiniRing label="On time" ring={dailyRings.quality} strokeClass="waves-ring-quality" />
    <MiniRing label="Reports" ring={dailyRings.care?.status === 'owner_missing' ? { status: 'unmeasured' } : dailyRings.care} strokeClass="waves-ring-reports" />
  </div>;
}

function FieldCounts({ board, salesLadder }) {
  const streak = board.streak?.consecutiveGoldPrior;
  const { reviews } = board;
  return (
    <div className="flex flex-wrap items-center justify-evenly gap-2 p-2 text-14 font-semibold"
      style={{ color: 'white', background: 'var(--waves-gold-ink)' }}>
      {streak != null && <span className="flex items-center gap-1"><Star size={14} fill="currentColor" aria-hidden />{streak}× Gold</span>}
      {salesLadder && <span>{salesLadder.hasLadderEvents === false ? 'Plans pending' : `${salesLadder.effectivePlans90d} plans`}</span>}
      {reviews && <span>{reviews.countedCount} reviews</span>}
    </div>
  );
}

// The field summary contains counts only. Keep it quiet while traveling or off shift.
export function TechFieldWinCard({ leanV3, board = {}, compact, scoreboardHref = '/admin/dispatch?tab=scoreboard' }) {
  if (!leanV3?.dailyRings || leanV3.fieldPaused !== false) return null;
  const { dailyRings, salesLadder } = leanV3;
  const paused = compact || dailyRings.pausedAtClockOut || dailyRings.clockStatus !== 'clocked_in';
  const score = board.monthly?.complete ? board.monthly.score : null;
  return <section className="tf-card mt-3" aria-label="Today's win card">
    <Link to={scoreboardHref} aria-label="Full scoreboard" className="tf-card-top tf-card-top--next"
      style={{ justifyContent: 'space-between', textDecoration: 'none', textTransform: 'none', letterSpacing: 0, minHeight: 48 }}>
      <span>My scoreboard · {clockLabel(dailyRings)}</span>
      <strong>{score != null ? `${score}/100` : 'View'} →</strong>
    </Link>
    {!paused && <>
      <div className="tf-card-main"><ThreeRingsRow dailyRings={dailyRings} /></div>
      <FieldCounts board={board} salesLadder={salesLadder} />
    </>}
  </section>;
}
